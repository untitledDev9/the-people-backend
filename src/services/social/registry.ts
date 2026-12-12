import { env } from "../../config/env.js";
import type { Platform, Publisher } from "./types.js";

/** Platform integrations register themselves here. A platform without one cannot be connected yet. */
const publishers = new Map<Platform, Publisher>();

export const registerPublisher = (platform: Platform, publisher: Publisher) => publishers.set(platform, publisher);
export const getPublisher = (platform: Platform) => publishers.get(platform);

/** Server environment variables each platform needs before it can be connected. */
const REQUIRED_ENV: Record<Platform, (keyof typeof env)[]> = {
  instagram: ["META_APP_ID", "META_APP_SECRET", "META_LOGIN_CONFIG_ID", "TOKEN_ENCRYPTION_KEY"],
  facebook: ["META_APP_ID", "META_APP_SECRET", "TOKEN_ENCRYPTION_KEY"],
  threads: ["THREADS_APP_ID", "THREADS_APP_SECRET", "TOKEN_ENCRYPTION_KEY"],
  youtube: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "TOKEN_ENCRYPTION_KEY"],
};

export const missingConfig = (platform: Platform): string[] => REQUIRED_ENV[platform].filter((key) => !env[key]);
