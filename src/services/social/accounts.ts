import { activePlatforms } from "./parked.js";
import { SocialAccount } from "../../models/SocialAccount.js";
import { PlatformPost } from "../../models/PlatformPost.js";
import { loadPublishingSettings } from "../../models/PublishingSettings.js";
import { decrypt, encrypt } from "../../utils/crypto.js";
import { getPublisher, missingConfig } from "./registry.js";
import { PLATFORMS, PLATFORM_LABELS, PublishError, type Platform } from "./types.js";

export interface ConnectedAccount {
  platform: Platform;
  accountId: string;
  displayName?: string;
  username?: string;
  avatarUrl?: string;
  accessToken: string;
  refreshToken?: string;
  tokenExpiresAt?: Date | null;
  scopes?: string[];
  meta?: Record<string, unknown>;
}

/** Called after a successful OAuth sign-in. */
export async function saveAccount(account: ConnectedAccount) {
  await SocialAccount.updateOne(
    { platform: account.platform },
    {
      $set: {
        accountId: account.accountId,
        displayName: account.displayName ?? "",
        username: account.username ?? "",
        avatarUrl: account.avatarUrl ?? "",
        accessToken: encrypt(account.accessToken),
        refreshToken: account.refreshToken ? encrypt(account.refreshToken) : "",
        tokenExpiresAt: account.tokenExpiresAt ?? null,
        scopes: account.scopes ?? [],
        meta: account.meta ?? {},
        status: "connected",
        lastError: "",
      },
    },
    { upsert: true },
  );
  await resumeWaitingPosts(account.platform);
}

/** Posts that were waiting for this account go out one interval apart, not all at once. */
export async function resumeWaitingPosts(platform: Platform) {
  const { intervalMinutes } = await loadPublishingSettings();
  const waiting = await PlatformPost.find({ platform, status: "requires_reconnection" }).sort({ createdAt: 1 }).select("_id");
  const now = Date.now();
  await Promise.all(
    waiting.map((post, i) =>
      PlatformPost.updateOne(
        { _id: post._id, status: "requires_reconnection" },
        { status: "queued", attempts: 0, lastError: "", state: {}, nextAttemptAt: new Date(now + i * intervalMinutes * 60_000) },
      ),
    ),
  );
}

export const disconnectAccount = (platform: Platform) => SocialAccount.deleteOne({ platform });

/** Platforms that can actually be posted to right now. */
export async function readyPlatforms(): Promise<Set<Platform>> {
  const accounts = await SocialAccount.find({ status: "connected" }).select("platform").lean();
  return new Set(accounts.map((a) => a.platform as Platform).filter((p) => getPublisher(p)));
}

export async function markAccountBroken(platform: Platform, status: "expired" | "invalid", error: string) {
  await SocialAccount.updateOne({ platform }, { status, lastError: error.slice(0, 500) });
}

/** The account with a working access token (renewed if needed). Null when not connected. */
export async function usableAccount(platform: Platform) {
  const account = await SocialAccount.findOne({ platform }).select("+accessToken +refreshToken");
  const publisher = getPublisher(platform);
  if (!account || account.status !== "connected" || !publisher) return null;

  let accessToken = decrypt(account.accessToken);
  const expiresSoon = account.tokenExpiresAt && account.tokenExpiresAt.getTime() < Date.now() + 5 * 60_000;
  if (expiresSoon) {
    if (!publisher.refresh || !account.refreshToken) {
      await markAccountBroken(platform, "expired", "The sign-in has expired.");
      return null;
    }
    try {
      const fresh = await publisher.refresh(decrypt(account.refreshToken));
      accessToken = fresh.accessToken;
      account.accessToken = encrypt(fresh.accessToken);
      if (fresh.refreshToken) account.refreshToken = encrypt(fresh.refreshToken);
      account.tokenExpiresAt = fresh.expiresAt;
      await account.save();
    } catch (err) {
      if (err instanceof PublishError && err.kind === "auth") {
        await markAccountBroken(platform, "expired", err.message);
        return null;
      }
      throw err;
    }
  }
  return { accountId: account.accountId, accessToken, meta: (account.meta ?? {}) as Record<string, unknown> };
}

/**
 * Sign-ins that last weeks (Threads) are renewed while they still have time left, so they never lapse just
 * because nothing happened to be posted near the end. Safe to call often.
 */
export async function renewEarly(now = new Date()) {
  for (const platform of PLATFORMS) {
    const publisher = getPublisher(platform);
    if (!publisher?.refresh || !publisher.refreshEarlyMs) continue;
    const account = await SocialAccount.findOne({ platform, status: "connected" }).select("+accessToken +refreshToken");
    if (!account?.refreshToken || !account.tokenExpiresAt) continue;
    if (account.tokenExpiresAt.getTime() > now.getTime() + publisher.refreshEarlyMs) continue;
    try {
      const fresh = await publisher.refresh(decrypt(account.refreshToken));
      account.accessToken = encrypt(fresh.accessToken);
      if (fresh.refreshToken) account.refreshToken = encrypt(fresh.refreshToken);
      account.tokenExpiresAt = fresh.expiresAt;
      await account.save();
    } catch (err) {
      if (err instanceof PublishError && err.kind === "auth") await markAccountBroken(platform, "expired", err.message);
      else console.error(`Renewing the ${platform} sign-in failed:`, err instanceof Error ? err.message : err);
    }
  }
}

/** What the dashboard shows. Contains no tokens. */
export async function listAccounts() {
  const accounts = await SocialAccount.find().lean();
  return activePlatforms().map((platform) => {
    const a = accounts.find((x) => x.platform === platform);
    const expired = a?.tokenExpiresAt && !getPublisher(platform)?.refresh && a.tokenExpiresAt.getTime() < Date.now();
    return {
      platform,
      label: PLATFORM_LABELS[platform],
      available: Boolean(getPublisher(platform)),
      missingConfig: missingConfig(platform),
      status: a ? (expired ? "expired" : a.status) : "disconnected",
      displayName: a?.displayName ?? "",
      username: a?.username ?? "",
      avatarUrl: a?.avatarUrl ?? "",
      error: a?.lastError ?? "",
      connectedAt: a?.updatedAt ?? null,
    };
  });
}
