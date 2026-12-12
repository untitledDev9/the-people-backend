import { env } from "../../config/env.js";
import { PlatformPost } from "../../models/PlatformPost.js";
import type { ConnectedAccount } from "./accounts.js";
import { registerProvider } from "./oauth.js";
import { registerPublisher } from "./registry.js";
import { sourceForVerticalVideo } from "./vertical.js";
import { PublishError, type PostStats, type PrepareResult, type Publisher } from "./types.js";

/**
 * Instagram Reels, through Meta's "Instagram API with Unified Login" (Facebook Login for Business).
 *
 * Signing in returns a system-user token that never expires, and the Instagram account the admin shared.
 * Posting is two steps, which fits the queue well:
 *   prepare: make a Reel "container" from the video address and wait until Instagram has processed it.
 *            Nothing is public yet, so this can safely be repeated.
 *   publish: media_publish makes it public. This is the one irreversible request.
 */
const GRAPH = "https://graph.facebook.com/v27.0";
const DIALOG = "https://www.facebook.com/v27.0/dialog/oauth";
const SCOPES = ["instagram_basic", "instagram_content_publish"];
/** Instagram accepts Reels from 3 seconds to 15 minutes. */
const MIN_SECONDS = 3;
const MAX_SECONDS = 15 * 60;

/** The video file is not ready to be read yet (Cloudinary is still making the vertical copy). Not a failure. */
class NotReady extends Error {}

type InstagramState = {
  sourceUrl?: string;
  reframed?: boolean;
  /** The Reel container made for this video. */
  containerId?: string;
};

/* ---------- Errors ---------- */

interface GraphError {
  error?: { message?: string; type?: string; code?: number; error_subcode?: number; is_transient?: boolean; error_user_msg?: string };
}

async function readError(res: Response): Promise<{ message: string; code: number; subcode: number; transient: boolean }> {
  let body: GraphError = {};
  try {
    body = (await res.json()) as GraphError;
  } catch {
    /* not JSON */
  }
  const e = body.error ?? {};
  return {
    message: (e.error_user_msg || e.message || res.statusText || `HTTP ${res.status}`).slice(0, 300),
    code: e.code ?? 0,
    subcode: e.error_subcode ?? 0,
    transient: e.is_transient === true,
  };
}

/** Meta's error codes, grouped by what to do about them. */
function classify(res: Response, e: Awaited<ReturnType<typeof readError>>, what: string): PublishError {
  const text = `${what}: ${e.message}${e.code ? ` (code ${e.code}${e.subcode ? `/${e.subcode}` : ""})` : ""}`.slice(0, 400);
  if (e.code === 190 || e.code === 102 || res.status === 401) {
    return new PublishError("auth", `${text}. Reconnect Instagram.`);
  }
  if (e.code === 10 || e.code === 283 || (e.code >= 200 && e.code <= 299)) {
    return new PublishError("auth", `${text}. Reconnect Instagram and allow every permission.`);
  }
  if ([4, 17, 32, 613].includes(e.code) || res.status === 429) return new PublishError("rate_limit", text, 30 * 60_000);
  if (e.code === 9007 || e.transient || e.code === 1 || e.code === 2 || res.status >= 500) return new PublishError("transient", text);
  return new PublishError("permanent", text);
}

/** Network failures and timeouts before a reply are worth retrying (for requests that post nothing). */
async function send(url: string, init: RequestInit, timeoutMs = 60_000): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
  } catch (err) {
    throw new PublishError("transient", `Could not reach ${new URL(url).hostname}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/* ---------- Sign-in ---------- */

registerProvider({
  id: "instagram",
  platforms: ["instagram"],

  authorizeUrl({ state, redirectUri }) {
    const params = new URLSearchParams({
      client_id: env.META_APP_ID,
      config_id: env.META_LOGIN_CONFIG_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      override_default_response_type: "true",
      state,
    });
    return `${DIALOG}?${params}`;
  },

  async complete({ code, redirectUri }): Promise<ConnectedAccount[]> {
    const tokenRes = await send(
      `${GRAPH}/oauth/access_token?${new URLSearchParams({
        client_id: env.META_APP_ID,
        client_secret: env.META_APP_SECRET,
        redirect_uri: redirectUri,
        code,
      })}`,
      {},
    );
    if (!tokenRes.ok) throw new Error(`Instagram sign-in failed: ${(await readError(tokenRes)).message}`);
    const token = (await tokenRes.json()) as { access_token?: string; expires_in?: number };
    if (!token.access_token) throw new Error("Instagram sign-in did not return an access token.");

    // The system-user token can see the Instagram accounts that were shared during sign-in.
    const listRes = await send(`${GRAPH}/me/assigned_instagram_accounts?fields=id,username,name,profile_picture_url`, {
      headers: bearer(token.access_token),
    });
    if (!listRes.ok) throw new Error(`Could not read the Instagram account: ${(await readError(listRes)).message}`);
    const accounts = ((await listRes.json()) as { data?: { id: string; username?: string; name?: string; profile_picture_url?: string }[] }).data ?? [];
    const account = accounts[0];
    if (!account) {
      throw new Error("No Instagram account was shared. Connect again and choose your Instagram professional account.");
    }
    return [
      {
        platform: "instagram",
        accountId: account.id,
        displayName: account.name || account.username,
        username: account.username,
        avatarUrl: account.profile_picture_url,
        accessToken: token.access_token,
        // A system-user token does not expire. If Meta does send an expiry, honour it.
        tokenExpiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000) : null,
        scopes: SCOPES,
      },
    ];
  },
});

/* ---------- The video file ---------- */

/** Instagram downloads the video itself, so the address must already answer. Cloudinary makes the 9:16 copy on first request. */
async function fileIsReady(url: string, reframed: boolean): Promise<void> {
  const res = await send(url, { headers: { Range: "bytes=0-0" } });
  void res.body?.cancel();
  if (res.status === 423) throw new NotReady();
  if (res.status !== 206 && res.status !== 200) {
    if (reframed && res.status < 500) throw new NotReady();
    throw new PublishError(res.status >= 500 ? "transient" : "permanent", `The stored video could not be read (HTTP ${res.status}).`);
  }
}

async function remember(postId: string, state: InstagramState) {
  await PlatformPost.updateOne({ _id: postId, status: { $in: ["queued", "processing"] } }, { $set: { state } });
}

/* ---------- Publishing ---------- */

const instagramPublisher: Publisher = {
  async prepare(ctx): Promise<PrepareResult> {
    const state = { ...ctx.state } as InstagramState;

    if (!state.containerId) {
      try {
        if (!state.sourceUrl) {
          const chosen = await sourceForVerticalVideo(ctx.videoUrl, ctx.videoPublicId);
          if (chosen.duration !== null && chosen.duration > MAX_SECONDS) {
            throw new PublishError("permanent", "This video is longer than 15 minutes, which Instagram does not accept for Reels.");
          }
          if (chosen.duration !== null && chosen.duration < MIN_SECONDS) {
            throw new PublishError("permanent", "This video is shorter than 3 seconds, which Instagram does not accept for Reels.");
          }
          state.sourceUrl = chosen.url;
          state.reframed = chosen.reframed;
        }
        await fileIsReady(state.sourceUrl, state.reframed ?? false);
      } catch (err) {
        if (err instanceof NotReady) return { ready: false, state, retryInMs: 15_000 };
        throw err;
      }

      // A container is only a draft. Making a second one by mistake posts nothing.
      const res = await send(`${GRAPH}/${ctx.accountId}/media`, {
        method: "POST",
        headers: { ...bearer(ctx.accessToken), "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ media_type: "REELS", video_url: state.sourceUrl!, caption: ctx.caption, share_to_feed: "true" }),
      });
      if (!res.ok) throw classify(res, await readError(res), "Starting the Instagram Reel");
      const created = (await res.json()) as { id?: string };
      if (!created.id) throw new PublishError("transient", "Instagram did not return a Reel id.");
      state.containerId = created.id;
      await remember(ctx.postId, state);
    }

    const res = await send(`${GRAPH}/${state.containerId}?fields=status_code,status`, { headers: bearer(ctx.accessToken) });
    if (!res.ok) throw classify(res, await readError(res), "Checking the Instagram Reel");
    const info = (await res.json()) as { status_code?: string; status?: string };

    switch (info.status_code) {
      case "FINISHED":
        return { ready: true, state };
      case "ERROR":
        throw new PublishError("permanent", `Instagram could not process the video${info.status ? `: ${info.status}` : ""}.`);
      case "EXPIRED":
        // The draft ran out of time before it was published. Make a new one.
        state.containerId = undefined;
        await remember(ctx.postId, state);
        throw new PublishError("transient", "The Instagram Reel draft expired. Starting it again.");
      case "PUBLISHED":
        throw new PublishError("permanent", "Instagram says this Reel was already published. Check the account.");
      default:
        return { ready: false, state, retryInMs: 20_000 }; // IN_PROGRESS
    }
  },

  async publish(ctx) {
    const containerId = (ctx.state as InstagramState).containerId;
    if (!containerId) throw new PublishError("permanent", "There is no Instagram Reel ready to publish.");

    // Plain fetch, not send(): if this request is lost on the way, we cannot tell whether Instagram posted it.
    // That must NOT be treated as "nothing was posted", so a network error here is left as an unknown error.
    const res = await fetch(`${GRAPH}/${ctx.accountId}/media_publish`, {
      method: "POST",
      headers: { ...bearer(ctx.accessToken), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ creation_id: containerId }),
      signal: AbortSignal.timeout(60_000),
      redirect: "manual",
    });
    if (!res.ok) {
      const e = await readError(res);
      // A server-side failure or a transient flag could mean it went through: leave it as unknown.
      if (res.status >= 500 || e.transient) throw new Error(`Instagram error while publishing: ${e.message}`);
      // 9007: "the media is not ready". Nothing was posted, so waiting and trying again is safe.
      throw classify(res, e, "Publishing on Instagram");
    }
    const posted = (await res.json()) as { id?: string };
    if (!posted.id) throw new Error("Instagram accepted the request but returned no post id.");

    // The post is already public. A missing link must never turn this into a failure.
    let url: string | undefined;
    try {
      const link = await fetch(`${GRAPH}/${posted.id}?fields=permalink`, { headers: bearer(ctx.accessToken), signal: AbortSignal.timeout(15_000) });
      if (link.ok) url = ((await link.json()) as { permalink?: string }).permalink;
    } catch {
      /* the link is a convenience */
    }
    return { externalId: posted.id, url };
  },
};

/**
 * Likes and comments come with instagram_basic. Views need the instagram_manage_insights permission, which this
 * app does not ask for, so they stay empty unless that is added later.
 */
instagramPublisher.stats = async (accessToken, ids) => {
  const out: Record<string, PostStats> = {};
  for (const id of ids) {
    const res = await send(`${GRAPH}/${id}?fields=like_count,comments_count`, { headers: bearer(accessToken) });
    if (!res.ok) throw classify(res, await readError(res), "Reading Instagram statistics");
    const m = (await res.json()) as { like_count?: number; comments_count?: number };
    let views: number | null = null;
    try {
      const ins = await send(`${GRAPH}/${id}/insights?metric=views`, { headers: bearer(accessToken) });
      if (ins.ok) views = ((await ins.json()) as { data?: { values?: { value?: number }[] }[] }).data?.[0]?.values?.[0]?.value ?? null;
    } catch {
      /* views are optional */
    }
    out[id] = { views, likes: m.like_count ?? null, comments: m.comments_count ?? null };
  }
  return out;
};

registerPublisher("instagram", instagramPublisher);
