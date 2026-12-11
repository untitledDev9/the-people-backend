import jwt from "jsonwebtoken";
import { env } from "../../config/env.js";
import type { ConnectedAccount } from "./accounts.js";
import type { Platform } from "./types.js";

/** One OAuth sign-in. A provider can connect several platforms (Meta: Instagram and Facebook). */
export interface OAuthProvider {
  /** The segment used in the callback URL: /api/admin/social/connect/<id>/callback */
  id: string;
  platforms: Platform[];
  authorizeUrl(args: { state: string; redirectUri: string; platform: Platform }): string;
  /** Trades the one-time code for tokens and works out which account was connected. */
  complete(args: { code: string; redirectUri: string; platform: Platform }): Promise<ConnectedAccount[]>;
}

const providers = new Map<string, OAuthProvider>();

export const registerProvider = (provider: OAuthProvider) => providers.set(provider.id, provider);
export const providerById = (id: string) => providers.get(id);
export const providerForPlatform = (platform: Platform) =>
  [...providers.values()].find((p) => p.platforms.includes(platform));

const AUDIENCE = "social-oauth";

interface StatePayload {
  platform: Platform;
  redirectUri: string;
  /** The admin who started the sign-in. The callback only completes for the same admin. */
  sub: string;
}

/**
 * The "state" value is a short-lived signed token, so nothing needs storing. It has its own
 * audience, which means it can never be used as an admin session, nor the other way round.
 */
export const signState = (payload: StatePayload) =>
  jwt.sign(payload, env.JWT_SECRET, { expiresIn: "10m", audience: AUDIENCE });

export function readState(token: string): StatePayload {
  return jwt.verify(token, env.JWT_SECRET, { audience: AUDIENCE }) as unknown as StatePayload;
}
