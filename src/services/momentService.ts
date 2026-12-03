import type { z } from "zod";
import { Moment } from "../models/Moment.js";
import { AppError } from "../utils/AppError.js";
import { assertOwnAsset, deleteAsset, type MediaAsset } from "./mediaService.js";
import type { momentInput, momentQuery, momentUpdate } from "../validators/moment.js";

const NEEDS_CONSENT = "Confirm that everyone shown agreed before publishing";

/** The only shape sent to public visitors. */
function toPublic(m: any) {
  return {
    id: String(m._id),
    kind: m.kind as "video" | "image",
    url: m.media.url as string,
    caption: (m.caption ?? "") as string,
    createdAt: m.createdAt as Date,
  };
}

function toAdmin(m: any) {
  return { ...toPublic(m), consentConfirmed: m.consentConfirmed as boolean, isPublished: m.isPublished as boolean };
}

export async function listMoments(q: z.infer<typeof momentQuery>, publicOnly: boolean) {
  const filter = publicOnly ? { isPublished: true, consentConfirmed: true } : {};
  const [items, total] = await Promise.all([
    Moment.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .lean(),
    Moment.countDocuments(filter),
  ]);
  return {
    items: items.map(publicOnly ? toPublic : toAdmin),
    page: q.page,
    limit: q.limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / q.limit)),
  };
}

export async function createMoment(input: z.infer<typeof momentInput>) {
  if (input.isPublished && !input.consentConfirmed) throw new AppError(400, NEEDS_CONSENT);
  const doc = await Moment.create({
    kind: input.kind,
    media: assertOwnAsset(input.asset, input.kind),
    caption: input.caption,
    consentConfirmed: input.consentConfirmed,
    isPublished: input.isPublished,
  });
  return toAdmin(doc.toObject());
}

export async function updateMoment(id: string, input: z.infer<typeof momentUpdate>) {
  const moment = await Moment.findById(id);
  if (!moment) throw new AppError(404, "Moment not found");
  if (input.caption !== undefined) moment.caption = input.caption;
  if (input.consentConfirmed !== undefined) moment.consentConfirmed = input.consentConfirmed;
  if (input.isPublished !== undefined) moment.isPublished = input.isPublished;
  if (input.isPublished && !moment.consentConfirmed) throw new AppError(400, NEEDS_CONSENT);
  // Withdrawing consent always takes it offline.
  if (!moment.consentConfirmed) moment.isPublished = false;
  await moment.save();
  return toAdmin(moment.toObject());
}

export async function deleteMoment(id: string) {
  const moment = await Moment.findByIdAndDelete(id).lean();
  if (!moment) throw new AppError(404, "Moment not found");
  await deleteAsset(moment.media as MediaAsset, moment.kind as "video" | "image");
}
