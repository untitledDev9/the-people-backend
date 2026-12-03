import { z } from "zod";

const caption = z.string().trim().max(300, "Keep the caption under 300 characters");
const asset = z.object({ url: z.string().url().max(600), publicId: z.string().min(1).max(300) });

export const momentInput = z.object({
  kind: z.enum(["video", "image"]),
  asset,
  caption: caption.optional().default(""),
  consentConfirmed: z.boolean().optional().default(false),
  isPublished: z.boolean().optional().default(false),
});

/** Only the fields sent are changed. The file itself cannot be swapped: delete and post again. */
export const momentUpdate = z.object({
  caption: caption.optional(),
  consentConfirmed: z.boolean().optional(),
  isPublished: z.boolean().optional(),
});

export const momentQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(48).default(12),
});
