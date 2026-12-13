import { Router } from "express";
import { isValidObjectId } from "mongoose";
import { PublishingSettings, loadPublishingSettings } from "../models/PublishingSettings.js";
import { env } from "../config/env.js";
import "../services/social/index.js";
import { disconnectAccount, listAccounts, readyPlatforms, saveAccount } from "../services/social/accounts.js";
import { providerById, providerForPlatform, readState, signState } from "../services/social/oauth.js";
import { missingConfig } from "../services/social/registry.js";
import { PLATFORM_LABELS } from "../services/social/types.js";
import { AiError, aiConfigured, draftCaptions, requireAi, rewriteWaiting } from "../services/publishing/ai.js";
import * as jobs from "../services/publishing/jobs.js";
import { catchUp, skipPlatform } from "../services/publishing/catchup.js";
import { getPlaybook, researchJob } from "../services/publishing/research.js";
import { recentActivity } from "../services/publishing/activity.js";
import { tick } from "../services/publishing/runner.js";
import { listJobs, listUnqueued, publishingOverview } from "../services/publishing/views.js";
import { AppError } from "../utils/AppError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import {
  aiDraftInput,
  catchUpInput,
  createJobsInput,
  jobActionInput,
  jobListQuery,
  jobUpdateInput,
  platformInput,
  publishingSettingsInput,
  resolveInput,
} from "../validators/social.js";

/** Mounted under /api/admin/social, behind the admin session and CSRF checks. */
export const socialRouter = Router();

function idParam(raw: unknown) {
  if (typeof raw !== "string" || !isValidObjectId(raw)) throw new AppError(400, "Invalid id");
  return raw;
}

const settingsView = async () => {
  const s = await loadPublishingSettings();
  return {
    intervalMinutes: s.intervalMinutes,
    paused: s.paused,
    autoEnqueue: s.autoEnqueue,
    holdMinutes: s.holdMinutes,
    keepInStep: s.keepInStep,
    maxBehind: s.maxBehind,
    stepIgnore: s.stepIgnore,
    defaultPlatforms: s.defaultPlatforms,
    captionTemplates: s.captionTemplates,
    aiEnabled: s.aiEnabled,
    researchEnabled: s.researchEnabled,
    researchLeadMinutes: s.researchLeadMinutes,
    playbook: s.aiPlaybook,
    aiBrief: s.aiBrief,
    aiConfigured: aiConfigured(),
  };
};

socialRouter.get("/overview", asyncHandler(async (_req, res) => {
  res.json(await publishingOverview());
}));

socialRouter.get("/activity", asyncHandler(async (req, res) => {
  const raw = typeof req.query.since === "string" ? new Date(req.query.since) : null;
  const since = raw && !Number.isNaN(raw.getTime()) ? raw : null;
  res.json(await recentActivity(since));
}));

socialRouter.get("/jobs", asyncHandler(async (req, res) => {
  const { view, page, limit } = jobListQuery.parse(req.query);
  res.json(await listJobs(view, page, limit));
}));

socialRouter.get("/unqueued", asyncHandler(async (req, res) => {
  const { page, limit } = jobListQuery.parse(req.query);
  res.json(await listUnqueued(page, limit));
}));

socialRouter.post("/jobs", asyncHandler(async (req, res) => {
  const { participantIds, mode, scheduledFor } = createJobsInput.parse(req.body);
  if (mode === "scheduled" && !scheduledFor) throw new AppError(400, "Choose a time in the future");
  for (const id of participantIds) await jobs.enqueue(id, { mode, scheduledFor });
  void tick();
  res.status(201).json({ ok: true });
}));

socialRouter.patch("/jobs/:id", asyncHandler(async (req, res) => {
  await jobs.updateJob(idParam(req.params.id), jobUpdateInput.parse(req.body));
  res.json({ ok: true });
}));

socialRouter.post("/jobs/:id/action", asyncHandler(async (req, res) => {
  const id = idParam(req.params.id);
  const input = jobActionInput.parse(req.body);
  if (input.action === "schedule") await jobs.schedule(id, input.scheduledFor);
  else if (input.action === "publish_now") await jobs.publishNow(id);
  else if (input.action === "queue") await jobs.addToQueue(id);
  else if (input.action === "remove") await jobs.removeFromQueue(id);
  else await jobs.setPaused(id, input.action === "pause");
  void tick();
  res.json({ ok: true });
}));

socialRouter.post("/posts/:id/retry", asyncHandler(async (req, res) => {
  await jobs.retryPost(idParam(req.params.id));
  void tick();
  res.json({ ok: true });
}));

socialRouter.post("/posts/:id/repost", asyncHandler(async (req, res) => {
  await jobs.repostPost(idParam(req.params.id));
  void tick();
  res.json({ ok: true });
}));

socialRouter.post("/posts/:id/resolve", asyncHandler(async (req, res) => {
  await jobs.markPublished(idParam(req.params.id), resolveInput.parse(req.body).url);
  res.json({ ok: true });
}));

// A suggestion for the caption editor. Nothing is saved.
socialRouter.post("/jobs/:id/ai-captions", asyncHandler(async (req, res) => {
  const { platforms } = aiDraftInput.parse(req.body ?? {});
  try {
    res.json(await draftCaptions(idParam(req.params.id), platforms ?? []));
  } catch (err) {
    if (err instanceof AiError) throw new AppError(err.kind === "rate_limit" ? 429 : 502, err.message);
    throw err;
  }
}));

// Studies earlier results and similar videos, then rewrites this video's captions that nobody edited by hand.
socialRouter.post("/jobs/:id/research", asyncHandler(async (req, res) => {
  requireAi();
  res.json(await researchJob(idParam(req.params.id)));
}));

// Rebuilds what the AI has learned now, instead of waiting for the next scheduled refresh.
socialRouter.post("/ai/playbook/refresh", asyncHandler(async (_req, res) => {
  requireAi();
  try {
    res.json({ playbook: await getPlaybook(true) });
  } catch (err) {
    if (err instanceof AiError) throw new AppError(err.kind === "rate_limit" ? 429 : 502, err.message);
    throw err;
  }
}));

// Writes AI captions for every waiting video that still has template captions. Runs in the background.
socialRouter.post("/ai/rewrite-waiting", asyncHandler(async (_req, res) => {
  res.status(202).json(await rewriteWaiting());
}));

socialRouter.get("/settings", asyncHandler(async (_req, res) => {
  res.json(await settingsView());
}));

socialRouter.put("/settings", asyncHandler(async (req, res) => {
  const input = publishingSettingsInput.parse(req.body);
  await loadPublishingSettings(); // make sure the document exists
  await PublishingSettings.updateOne({ key: "main" }, { $set: input });
  void tick();
  res.json(await settingsView());
}));

socialRouter.get("/accounts", asyncHandler(async (_req, res) => {
  res.json({ items: await listAccounts() });
}));

/* ---------- Connecting an account (OAuth) ---------- */

const callbackUri = (origin: string, providerId: string) => `${origin}/api/admin/social/connect/${providerId}/callback`;

// Step 1: the dashboard asks where to send the admin. Sent as a POST so it needs the CSRF header.
socialRouter.post("/connect/:platform/start", asyncHandler(async (req, res) => {
  const platform = platformInput.parse(req.params.platform);
  const provider = providerForPlatform(platform);
  if (!provider) throw new AppError(400, `Connecting ${PLATFORM_LABELS[platform]} is not available yet.`);
  const missing = missingConfig(platform);
  if (missing.length) throw new AppError(503, `The server still needs: ${missing.join(", ")}`);

  // The callback must go back through the same site the admin is using (that is where their session cookie lives).
  const origin = req.get("Origin") ?? env.clientOrigins[0];
  if (!origin || !env.clientOrigins.includes(origin)) throw new AppError(400, "Unknown site address");
  const redirectUri = callbackUri(origin, provider.id);
  const state = signState({ platform, redirectUri, sub: req.adminId! });
  res.json({ url: provider.authorizeUrl({ state, redirectUri, platform }) });
}));

// Step 2: the platform sends the admin's browser back here. Always ends with a redirect to the dashboard.
socialRouter.get("/connect/:provider/callback", asyncHandler(async (req, res) => {
  let origin = env.clientOrigins[0] ?? "";
  const back = (params: Record<string, string>) =>
    res.redirect(`${origin}/sharp/social?${new URLSearchParams({ tab: "accounts", ...params })}`);

  try {
    const { code, state, error } = req.query;
    if (typeof state !== "string") throw new AppError(400, "The sign-in link is incomplete.");
    const payload = readState(state);
    const stateOrigin = new URL(payload.redirectUri).origin;
    if (env.clientOrigins.includes(stateOrigin)) origin = stateOrigin;

    if (payload.sub !== req.adminId) throw new AppError(403, "This sign-in was started by someone else.");
    const provider = providerById(String(req.params.provider));
    if (!provider || !provider.platforms.includes(payload.platform)) throw new AppError(400, "Unknown sign-in provider.");
    if (typeof error === "string") {
      throw new AppError(400, error === "access_denied" ? "Permission was not granted, so nothing was connected." : `The platform refused the sign-in (${error.slice(0, 80)}).`);
    }
    if (typeof code !== "string") throw new AppError(400, "The platform did not send a sign-in code.");

    const accounts = await provider.complete({ code, redirectUri: payload.redirectUri, platform: payload.platform });
    for (const account of accounts) await saveAccount(account);
    back({ connected: payload.platform });
  } catch (err) {
    console.error("Social connect failed:", err instanceof Error ? err.message : err);
    const message = err instanceof Error && err.name !== "JsonWebTokenError" && err.name !== "TokenExpiredError"
      ? err.message
      : "The sign-in link expired. Please try again.";
    back({ error: message.slice(0, 300) });
  }
}));

// Adds a platform to every earlier video that does not have it, spread out one interval apart.
socialRouter.post("/accounts/:platform/catch-up", asyncHandler(async (req, res) => {
  const platform = platformInput.parse(req.params.platform);
  if (!(await readyPlatforms()).has(platform)) throw new AppError(409, `Connect ${PLATFORM_LABELS[platform]} first.`);
  const { everyMinutes } = catchUpInput.parse(req.body ?? {});
  res.json(await catchUp(platform, everyMinutes));
  void tick();
}));

// Stops sending to a platform that will not be used: cancels what is waiting for it.
socialRouter.post("/accounts/:platform/skip", asyncHandler(async (req, res) => {
  res.json(await skipPlatform(platformInput.parse(req.params.platform)));
}));

socialRouter.delete("/accounts/:platform", asyncHandler(async (req, res) => {
  await disconnectAccount(platformInput.parse(req.params.platform));
  res.json({ ok: true });
}));
