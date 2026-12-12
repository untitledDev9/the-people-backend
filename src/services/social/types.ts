export const PLATFORMS = ["instagram", "facebook", "youtube", "threads"] as const;
export type Platform = (typeof PLATFORMS)[number];

export const PLATFORM_LABELS: Record<Platform, string> = {
  instagram: "Instagram",
  facebook: "Facebook",
  youtube: "YouTube",
  threads: "Threads",
};

export const POST_STATUSES = [
  "pending", // waiting for its turn
  "queued", // released, waiting for the worker
  "processing", // the video is being prepared or checked by the platform
  "publishing", // the final "post it" request is in flight
  "published",
  "failed",
  "requires_reconnection",
  "needs_review", // we cannot tell whether it went through, so we never retry on our own
  "cancelled",
] as const;
export type PostStatus = (typeof POST_STATUSES)[number];

export interface PublishContext {
  postId: string;
  caption: string;
  /** The stored Cloudinary video. Platform-specific versions are derived from it, never over it. */
  videoUrl: string;
  videoPublicId: string;
  accountId: string;
  accessToken: string;
  meta: Record<string, unknown>;
  /** Whatever `prepare` saved last time (container id, upload id...). */
  state: Record<string, unknown>;
}

export type PrepareResult =
  | { ready: true; state: Record<string, unknown> }
  | { ready: false; state: Record<string, unknown>; retryInMs: number };

/** How a published post is doing. A number is null when the platform does not give it. */
export interface PostStats {
  views: number | null;
  likes: number | null;
  comments: number | null;
}

export interface Publisher {
  /** Renew the sign-in when it has less than this long left, even if nobody is posting. For tokens that last weeks. */
  refreshEarlyMs?: number;
  /** Views, likes and comments for posts that are already public. Keyed by the platform's own id. Read-only. */
  stats?(accessToken: string, externalIds: string[]): Promise<Record<string, PostStats>>;
  /** Upload and wait for processing. Must be safe to run again: nothing becomes public here. */
  prepare(ctx: PublishContext): Promise<PrepareResult>;
  /**
   * The one request that makes the post public. Resolve only when the platform confirms it.
   * Throw a PublishError only when you KNOW nothing was posted; any other error means "unknown".
   */
  publish(ctx: PublishContext): Promise<{ externalId: string; url?: string }>;
  /** For platforms whose access tokens expire and can be renewed. */
  refresh?(refreshToken: string): Promise<{ accessToken: string; refreshToken?: string; expiresAt: Date | null }>;
}

export type PublishErrorKind = "auth" | "rate_limit" | "transient" | "permanent";

export class PublishError extends Error {
  constructor(
    public kind: PublishErrorKind,
    message: string,
    public retryAfterMs?: number,
  ) {
    super(message);
  }
}
