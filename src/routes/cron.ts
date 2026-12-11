import { createHash, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { env } from "../config/env.js";
import { tick } from "../services/publishing/runner.js";
import { AppError } from "../utils/AppError.js";

/**
 * Free hosting puts an idle server to sleep, which also stops the publishing schedule. A scheduler
 * service calling this every few minutes keeps the server awake and runs anything that is due.
 */
export const cronRouter = Router();

const digest = (value: string) => createHash("sha256").update(value).digest();

cronRouter.all("/tick", (req, res, next) => {
  if (!env.CRON_SECRET) return next(new AppError(503, "CRON_SECRET is not configured"));
  const given = req.get("Authorization") ?? "";
  if (!timingSafeEqual(digest(given), digest(`Bearer ${env.CRON_SECRET}`))) return next(new AppError(401, "Not authorised"));
  void tick(); // answer straight away: schedulers give up on slow requests
  res.status(202).json({ ok: true, workerEnabled: env.publishWorkerEnabled });
});
