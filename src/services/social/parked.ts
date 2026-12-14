import { env } from "../../config/env.js";
import { PLATFORMS } from "./types.js";

/**
 * Platforms put aside for now (Facebook, until there is a Page to post to). They are hidden everywhere and
 * nothing is queued for them. To bring one back, take it out of PARKED_PLATFORMS on the server and add it to
 * PLATFORMS in the client's types/social.ts.
 */
export const isParked = (platform: string) => env.parkedPlatforms.includes(platform);

export const activePlatforms = () => PLATFORMS.filter((p) => !isParked(p));
