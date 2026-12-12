import { env } from "../../config/env.js";
import { PlatformPost } from "../../models/PlatformPost.js";
import type { ConnectedAccount } from "./accounts.js";
import { registerProvider } from "./oauth.js";
import { registerPublisher } from "./registry.js";
import { sourceForVerticalVideo } from "./vertical.js";
import { PublishError, type PostStats, type PublishContext, type PrepareResult, type Publisher } from "./types.js";

/**
 * YouTube Shorts.
 *
 * The video is uploaded as PRIVATE first (prepare), then switched to public once YouTube has finished
 * processing it (publish). That keeps the irreversible step tiny and safe to repeat, and it means we
 * only report "published" after YouTube itself says the video is public.
 *
 * Changing a video's privacy needs the youtube.force-ssl scope; youtube.upload alone cannot do it.
 */
const SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/youtube/v3";
const UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/videos";

/** Chunks must be a multiple of 256 KiB. Four MiB keeps memory low and lets the dashboard show progress often. */
const CHUNK = 16 * 256 * 1024;
/** One prepare() call uploads for at most this long, then carries on next time. The post lock lasts 15 minutes. */
const UPLOAD_BUDGET_MS = 8 * 60_000;
const PEOPLE_AND_BLOGS = "22";
/** Longer than three minutes and YouTube no longer counts it as a Short. */
const MAX_SHORT_SECONDS = 180;

/** The video file is not ready to be read yet (Cloudinary is still making the vertical copy). Not a failure. */
class NotReady extends Error {}

type YoutubeState = {
  sessionUri?: string;
  offset?: number;
  total?: number;
  contentType?: string;
  videoId?: string;
  /** The file that is uploaded: the stored video, or its 9:16 copy when the original is landscape. */
  sourceUrl?: string;
  reframed?: boolean;
  /** How many times in a row YouTube said it could not find the uploaded video. */
  missing?: number;
};

/* ---------- Errors ---------- */

const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "uploadLimitExceeded"]);
const QUOTA_REASONS = new Set(["quotaExceeded", "dailyLimitExceeded"]);

async function failure(res: Response, what: string): Promise<PublishError> {
  let message = res.statusText || `HTTP ${res.status}`;
  let reason = "";
  try {
    const body = (await res.json()) as {
      error?: string | { message?: string; errors?: { reason?: string }[] };
      error_description?: string;
    };
    if (typeof body.error === "string") {
      reason = body.error;
      message = body.error_description ?? body.error;
    } else if (body.error) {
      reason = body.error.errors?.[0]?.reason ?? "";
      message = body.error.message ?? message;
    }
  } catch {
    /* the body was not JSON */
  }
  const text = `${what}: ${message}${reason ? ` (${reason})` : ""}`.slice(0, 400);
  const retryAfter = Number(res.headers.get("retry-after")) * 1000 || undefined;

  if (res.status === 401 || reason === "invalid_grant" || reason === "authError") return new PublishError("auth", text);
  if (QUOTA_REASONS.has(reason)) return new PublishError("rate_limit", text, 60 * 60_000);
  if (RATE_LIMIT_REASONS.has(reason) || res.status === 429) return new PublishError("rate_limit", text, retryAfter ?? 10 * 60_000);
  if (res.status === 403 && ["insufficientPermissions", "forbidden", "youtubeSignupRequired"].includes(reason)) {
    return new PublishError("auth", `${text}. Reconnect YouTube and allow every permission.`);
  }
  if (res.status === 408 || res.status >= 500) return new PublishError("transient", text, retryAfter);
  return new PublishError("permanent", text);
}

/** Network failures and timeouts are worth retrying. */
async function send(url: string, init: RequestInit, timeoutMs = 60_000): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
  } catch (err) {
    throw new PublishError("transient", `Could not reach ${new URL(url).hostname}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/* ---------- Sign-in ---------- */

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

async function tokenRequest(params: Record<string, string>): Promise<TokenResponse> {
  const res = await send(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, ...params }),
  });
  if (!res.ok) throw await failure(res, "Google sign-in");
  return (await res.json()) as TokenResponse;
}

interface Channel {
  id: string;
  snippet?: { title?: string; customUrl?: string; thumbnails?: { default?: { url?: string } } };
}

async function ownChannel(accessToken: string): Promise<Channel> {
  const res = await send(`${API}/channels?part=snippet&mine=true`, { headers: bearer(accessToken) });
  if (!res.ok) throw await failure(res, "Reading the YouTube channel");
  const body = (await res.json()) as { items?: Channel[] };
  const channel = body.items?.[0];
  if (!channel) {
    throw new Error("This Google account has no YouTube channel yet. Create one at youtube.com, then connect again.");
  }
  return channel;
}

registerProvider({
  id: "google",
  platforms: ["youtube"],

  authorizeUrl({ state, redirectUri }) {
    const params = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: SCOPE,
      access_type: "offline", // gives us a refresh token, so nobody has to sign in again every hour
      prompt: "consent", // makes Google send that refresh token even when reconnecting
      include_granted_scopes: "true",
      state,
    });
    return `${AUTH_URL}?${params}`;
  },

  async complete({ code, redirectUri }): Promise<ConnectedAccount[]> {
    const tokens = await tokenRequest({ code, redirect_uri: redirectUri, grant_type: "authorization_code" });
    const granted = tokens.scope?.split(" ") ?? [];
    if (!granted.includes(SCOPE)) {
      throw new Error("YouTube access was not fully allowed. Connect again and tick every permission box.");
    }
    if (!tokens.refresh_token) {
      throw new Error(
        "Google did not return a long-lived sign-in. Remove this app at myaccount.google.com/permissions, then connect again.",
      );
    }
    const channel = await ownChannel(tokens.access_token);
    return [
      {
        platform: "youtube",
        accountId: channel.id,
        displayName: channel.snippet?.title,
        username: channel.snippet?.customUrl?.replace(/^@/, ""),
        avatarUrl: channel.snippet?.thumbnails?.default?.url,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        tokenExpiresAt: new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000),
        scopes: granted,
      },
    ];
  },
});

/* ---------- The video file ---------- */

interface Source {
  total: number;
  contentType: string;
}

/** Asks Cloudinary for one byte to learn the file size without downloading it. */
async function probeSource(url: string, reframed = false): Promise<Source> {
  const res = await send(url, { headers: { Range: "bytes=0-0" } });
  if (res.status === 423) throw new NotReady(); // Cloudinary is still creating the copy
  if (res.status !== 206 && res.status !== 200) {
    throw new PublishError(res.status >= 500 ? "transient" : "permanent", `The stored video could not be read (HTTP ${res.status}).`);
  }
  const type = res.headers.get("content-type") ?? "";
  void res.body?.cancel();
  const total =
    res.status === 206
      ? Number(/\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "")?.[1])
      : Number(res.headers.get("content-length"));
  if (!total) {
    if (reframed) throw new NotReady();
    throw new PublishError("transient", "Could not tell how large the stored video is.");
  }
  return { total, contentType: type.startsWith("video/") ? type : "application/octet-stream" };
}

async function readRange(url: string, start: number, end: number): Promise<Uint8Array> {
  const res = await send(url, { headers: { Range: `bytes=${start}-${end}` } }, 5 * 60_000);
  if (res.status !== 206) {
    throw new PublishError("transient", `The stored video did not answer a range request (HTTP ${res.status}).`);
  }
  const data = new Uint8Array(await res.arrayBuffer());
  if (data.length !== end - start + 1) throw new PublishError("transient", "The stored video was cut short while reading.");
  return data;
}

/* ---------- Upload ---------- */

/** Title is the first line, description the rest (or the title again when there is only one line). */
export function videoText(caption: string) {
  const clean = caption.replace(/[<>]/g, "").trim();
  const [first = "", ...rest] = clean.split("\n");
  const title = first.trim().slice(0, 100) || "Untitled";
  return { title, description: rest.join("\n").trim() || title };
}

async function startSession(ctx: PublishContext, source: Source): Promise<string> {
  const { title, description } = videoText(ctx.caption);
  const res = await send(`${UPLOAD_URL}?uploadType=resumable&part=snippet,status`, {
    method: "POST",
    headers: {
      ...bearer(ctx.accessToken),
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Length": String(source.total),
      "X-Upload-Content-Type": source.contentType,
    },
    body: JSON.stringify({
      snippet: { title, description, categoryId: PEOPLE_AND_BLOGS },
      // Private until YouTube has processed it and we switch it on.
      status: { privacyStatus: "private", selfDeclaredMadeForKids: false, embeddable: true, publicStatsViewable: true, license: "youtube" },
    }),
  });
  if (!res.ok) throw await failure(res, "Starting the YouTube upload");
  const location = res.headers.get("location");
  if (!location) throw new PublishError("transient", "YouTube did not return an upload address.");
  return location;
}

type UploadReply = { kind: "done"; videoId: string } | { kind: "partial"; offset: number } | { kind: "expired" };

async function readReply(res: Response, what: string): Promise<UploadReply> {
  if (res.status === 200 || res.status === 201) {
    const video = (await res.json()) as { id?: string };
    if (!video.id) throw new PublishError("transient", "YouTube finished the upload but did not return a video id.");
    return { kind: "done", videoId: video.id };
  }
  if (res.status === 308) {
    const last = /bytes=0-(\d+)/.exec(res.headers.get("range") ?? "")?.[1];
    return { kind: "partial", offset: last ? Number(last) + 1 : 0 };
  }
  if (res.status === 404 || res.status === 410) return { kind: "expired" };
  throw await failure(res, what);
}

/** Asks YouTube how much of the file it already has, so an interrupted upload carries on. */
async function askProgress(ctx: PublishContext, state: YoutubeState): Promise<UploadReply> {
  const res = await send(state.sessionUri!, {
    method: "PUT",
    headers: { ...bearer(ctx.accessToken), "Content-Range": `bytes */${state.total}` },
    body: new Uint8Array(0),
  });
  return readReply(res, "Checking the YouTube upload");
}

async function sendChunk(ctx: PublishContext, state: YoutubeState, start: number, data: Uint8Array): Promise<UploadReply> {
  const res = await send(
    state.sessionUri!,
    {
      method: "PUT",
      headers: {
        ...bearer(ctx.accessToken),
        "Content-Type": state.contentType ?? "application/octet-stream",
        "Content-Range": `bytes ${start}-${start + data.length - 1}/${state.total}`,
      },
      body: data as BodyInit,
    },
    5 * 60_000,
  );
  return readReply(res, "Uploading to YouTube");
}

/** What we know is saved straight away, so a restart picks the upload up where it stopped. */
async function remember(ctx: PublishContext, state: YoutubeState) {
  await PlatformPost.updateOne({ _id: ctx.postId, status: { $in: ["queued", "processing"] } }, { $set: { state } });
}

/** Uploads (or carries on uploading). Returns true once YouTube has the whole file. */
async function upload(ctx: PublishContext, state: YoutubeState): Promise<boolean> {
  const startedAt = Date.now();
  if (!state.sourceUrl) {
    const chosen = await sourceForVerticalVideo(ctx.videoUrl, ctx.videoPublicId);
    if (chosen.duration && chosen.duration > MAX_SHORT_SECONDS) {
      throw new PublishError("permanent", "This video is longer than 3 minutes, so YouTube would not treat it as a Short. Trim it or post it by hand.");
    }
    state.sourceUrl = chosen.url;
    state.reframed = chosen.reframed;
  }
  const sourceUrl = state.sourceUrl;
  const source = await probeSource(sourceUrl, state.reframed);

  if (state.sessionUri && state.total !== source.total) {
    // The stored video changed since the upload began. Start again.
    state.sessionUri = undefined;
  }

  const reset = () => {
    state.sessionUri = undefined;
    state.offset = 0;
  };

  if (state.sessionUri) {
    const reply = await askProgress(ctx, state);
    if (reply.kind === "done") {
      state.videoId = reply.videoId;
      return true;
    }
    if (reply.kind === "expired") reset();
    else state.offset = reply.offset;
  }

  if (!state.sessionUri) {
    state.total = source.total;
    state.contentType = source.contentType;
    state.offset = 0;
    state.sessionUri = await startSession(ctx, source);
    await remember(ctx, state);
  }

  while ((state.offset ?? 0) < source.total) {
    if (Date.now() - startedAt > UPLOAD_BUDGET_MS) {
      await remember(ctx, state);
      return false;
    }
    const start = state.offset ?? 0;
    const end = Math.min(start + CHUNK, source.total) - 1;
    const reply = await sendChunk(ctx, state, start, await readRange(sourceUrl, start, end));

    if (reply.kind === "done") {
      state.videoId = reply.videoId;
      return true;
    }
    if (reply.kind === "expired") {
      reset();
      await remember(ctx, state);
      throw new PublishError("transient", "The YouTube upload session expired. Starting it again.");
    }
    state.offset = reply.offset;
    await remember(ctx, state);
  }

  // Everything was sent but we never saw the final reply. Ask for it.
  const reply = await askProgress(ctx, state);
  if (reply.kind === "done") {
    state.videoId = reply.videoId;
    return true;
  }
  state.offset = reply.kind === "partial" ? reply.offset : 0;
  return false;
}

/* ---------- Checking and publishing ---------- */

interface VideoInfo {
  id: string;
  status?: { uploadStatus?: string; privacyStatus?: string; failureReason?: string; rejectionReason?: string };
  processingDetails?: { processingStatus?: string; processingFailureReason?: string };
}

async function readVideo(accessToken: string, id: string): Promise<VideoInfo | null> {
  const res = await send(`${API}/videos?part=status,processingDetails&id=${encodeURIComponent(id)}`, { headers: bearer(accessToken) });
  if (!res.ok) throw await failure(res, "Checking the YouTube video");
  return ((await res.json()) as { items?: VideoInfo[] }).items?.[0] ?? null;
}

const youtubePublisher: Publisher = {
  async prepare(ctx): Promise<PrepareResult> {
    const state = { ...ctx.state } as YoutubeState;

    if (!state.videoId) {
      try {
        if (!(await upload(ctx, state))) return { ready: false, state, retryInMs: 2_000 };
      } catch (err) {
        if (err instanceof NotReady) return { ready: false, state, retryInMs: 15_000 };
        throw err;
      }
    }

    const video = await readVideo(ctx.accessToken, state.videoId!);
    if (!video) {
      // Right after an upload the video can take a moment to show up.
      state.missing = (state.missing ?? 0) + 1;
      if (state.missing > 10) {
        throw new PublishError("permanent", "The uploaded video is no longer on YouTube. It may have been deleted.");
      }
      return { ready: false, state, retryInMs: 30_000 };
    }
    state.missing = 0;

    const { uploadStatus, failureReason, rejectionReason } = video.status ?? {};
    if (uploadStatus === "rejected" || uploadStatus === "deleted") {
      throw new PublishError("permanent", `YouTube rejected the video${rejectionReason ? ` (${rejectionReason})` : ""}.`);
    }
    if (uploadStatus === "failed" || video.processingDetails?.processingStatus === "failed") {
      throw new PublishError("permanent", `YouTube could not process the video${failureReason ? ` (${failureReason})` : ""}.`);
    }
    if (uploadStatus === "processed" || video.processingDetails?.processingStatus === "succeeded") {
      return { ready: true, state };
    }
    return { ready: false, state, retryInMs: 30_000 };
  },

  async publish(ctx) {
    const id = (ctx.state as YoutubeState).videoId;
    if (!id) throw new PublishError("permanent", "There is no uploaded video to publish.");

    // Setting the same privacy twice changes nothing, so every failure here is safe to retry or report.
    // The fields besides privacyStatus are sent because YouTube resets them when they are left out.
    const res = await send(`${API}/videos?part=status`, {
      method: "PUT",
      headers: { ...bearer(ctx.accessToken), "Content-Type": "application/json" },
      body: JSON.stringify({
        id,
        status: { privacyStatus: "public", selfDeclaredMadeForKids: false, embeddable: true, publicStatsViewable: true, license: "youtube" },
      }),
    });
    if (!res.ok) throw await failure(res, "Publishing on YouTube");

    const video = (await res.json()) as VideoInfo;
    if (video.status?.privacyStatus !== "public") {
      throw new PublishError("permanent", "YouTube did not make the video public. Check the video in YouTube Studio.");
    }
    return { externalId: id, url: `https://www.youtube.com/shorts/${id}` };
  },

  async stats(accessToken, ids) {
    const out: Record<string, PostStats> = {};
    for (let i = 0; i < ids.length; i += 50) {
      const batch = ids.slice(i, i + 50);
      const res = await send(`${API}/videos?part=statistics&id=${batch.map(encodeURIComponent).join(",")}`, { headers: bearer(accessToken) });
      if (!res.ok) throw await failure(res, "Reading YouTube statistics");
      const items = ((await res.json()) as { items?: { id: string; statistics?: Record<string, string> }[] }).items ?? [];
      for (const v of items) {
        const n = (key: string) => (v.statistics?.[key] === undefined ? null : Number(v.statistics[key]));
        out[v.id] = { views: n("viewCount"), likes: n("likeCount"), comments: n("commentCount") };
      }
    }
    return out;
  },

  async refresh(refreshToken) {
    const tokens = await tokenRequest({ refresh_token: refreshToken, grant_type: "refresh_token" });
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token, // Google normally keeps the old one
      expiresAt: new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000),
    };
  },
};

registerPublisher("youtube", youtubePublisher);
