import { env } from "../../config/env.js";
import { PlatformPost } from "../../models/PlatformPost.js";
import type { ConnectedAccount } from "./accounts.js";
import { NotReady, classify as classifyGraph, fileIsReady, readError, send, type ReadError } from "./graph.js";
import { registerProvider } from "./oauth.js";
import { registerPublisher } from "./registry.js";
import { sourceForVerticalVideo } from "./vertical.js";
import { PublishError, type PostStats, type PrepareResult, type Publisher } from "./types.js";

/**
 * Threads video posts.
 *
 * Threads has its own sign-in and its own app ID and secret (App settings > Basic > "Threads App ID"), separate
 * from the Instagram one. The sign-in gives a token that lasts 60 days and is renewed before it runs out.
 * Posting is two steps, like Instagram: prepare makes a draft ("container") and waits for Threads to process the
 * video, publish makes it public. Only that last request cannot be undone.
 */
const AUTH_URL = "https://threads.com/oauth/authorize";
const GRAPH = "https://graph.threads.com";
const API = `${GRAPH}/v1.0`;
const SCOPE = "threads_basic,threads_content_publish";
/** Threads accepts videos up to 5 minutes. */
const MAX_SECONDS = 300;
/** Threads asks for about 30 seconds between making the draft and publishing it. */
const FIRST_CHECK_MS = 30_000;
const DAY = 24 * 60 * 60_000;

type ThreadsState = { sourceUrl?: string; reframed?: boolean; containerId?: string };

const classify = (res: Response, e: ReadError, what: string) => classifyGraph(res, e, what, "Threads");
const remember = (postId: string, state: ThreadsState) =>
  PlatformPost.updateOne({ _id: postId, status: { $in: ["queued", "processing"] } }, { $set: { state } });

/* ---------- Sign-in ---------- */

registerProvider({
  id: "threads",
  platforms: ["threads"],

  authorizeUrl({ state, redirectUri }) {
    const params = new URLSearchParams({
      client_id: env.THREADS_APP_ID,
      redirect_uri: redirectUri,
      scope: SCOPE,
      response_type: "code",
      state,
    });
    return `${AUTH_URL}?${params}`;
  },

  async complete({ code, redirectUri }): Promise<ConnectedAccount[]> {
    const shortRes = await send(`${GRAPH}/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.THREADS_APP_ID,
        client_secret: env.THREADS_APP_SECRET,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
        code,
      }),
    });
    if (!shortRes.ok) throw new Error(`Threads sign-in failed: ${(await readError(shortRes)).message}`);
    // user_id comes back as a number too large for JavaScript. Read it from the text so no digit is lost.
    const raw = await shortRes.text();
    const short = JSON.parse(raw) as { access_token?: string };
    const userId = /"user_id"\s*:\s*"?(\d+)"?/.exec(raw)?.[1];
    if (!short.access_token || !userId) throw new Error("Threads sign-in did not return an access token.");

    const longRes = await send(
      `${GRAPH}/access_token?${new URLSearchParams({ grant_type: "th_exchange_token", client_secret: env.THREADS_APP_SECRET, access_token: short.access_token })}`,
      {},
    );
    if (!longRes.ok) throw new Error(`Threads could not extend the sign-in: ${(await readError(longRes)).message}`);
    const long = (await longRes.json()) as { access_token?: string; expires_in?: number };
    if (!long.access_token) throw new Error("Threads did not return a long-lived token.");

    const profileRes = await send(
      `${API}/${userId}?${new URLSearchParams({ fields: "id,username,name,threads_profile_picture_url", access_token: long.access_token })}`,
      {},
    );
    if (!profileRes.ok) throw new Error(`Could not read the Threads profile: ${(await readError(profileRes)).message}`);
    const me = (await profileRes.json()) as { username?: string; name?: string; threads_profile_picture_url?: string };

    return [
      {
        platform: "threads",
        accountId: userId,
        displayName: me.name || me.username,
        username: me.username,
        avatarUrl: me.threads_profile_picture_url,
        accessToken: long.access_token,
        // A Threads token is renewed with itself, so it is kept as the "refresh token" too.
        refreshToken: long.access_token,
        tokenExpiresAt: new Date(Date.now() + (long.expires_in ?? 60 * 24 * 3600) * 1000),
        scopes: SCOPE.split(","),
      },
    ];
  },
});

/* ---------- Publishing ---------- */

const form = (token: string, fields: Record<string, string>) => ({
  method: "POST" as const,
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ ...fields, access_token: token }),
});

const threadsPublisher: Publisher = {
  /** Renew when 30 days of the 60 are left. The token must be at least a day old and not expired. */
  refreshEarlyMs: 30 * DAY,

  async prepare(ctx): Promise<PrepareResult> {
    const state = { ...ctx.state } as ThreadsState;

    if (!state.containerId) {
      try {
        if (!state.sourceUrl) {
          const chosen = await sourceForVerticalVideo(ctx.videoUrl, ctx.videoPublicId);
          if (chosen.duration !== null && chosen.duration > MAX_SECONDS) {
            throw new PublishError("permanent", "This video is longer than 5 minutes, which Threads does not accept.");
          }
          state.sourceUrl = chosen.url;
          state.reframed = chosen.reframed;
        }
        await fileIsReady(state.sourceUrl, state.reframed ?? false);
      } catch (err) {
        if (err instanceof NotReady) return { ready: false, state, retryInMs: 15_000 };
        throw err;
      }

      // A container is only a draft. A second one made by mistake posts nothing.
      const res = await send(`${API}/${ctx.accountId}/threads`, form(ctx.accessToken, { media_type: "VIDEO", video_url: state.sourceUrl!, text: ctx.caption }));
      if (!res.ok) throw classify(res, await readError(res), "Starting the Threads post");
      const created = (await res.json()) as { id?: string };
      if (!created.id) throw new PublishError("transient", "Threads did not return a post id.");
      state.containerId = created.id;
      await remember(ctx.postId, state);
      return { ready: false, state, retryInMs: FIRST_CHECK_MS }; // give Threads its 30 seconds
    }

    const res = await send(`${API}/${state.containerId}?${new URLSearchParams({ fields: "status,error_message", access_token: ctx.accessToken })}`, {});
    if (!res.ok) throw classify(res, await readError(res), "Checking the Threads post");
    const info = (await res.json()) as { status?: string; error_message?: string };

    switch (info.status) {
      case "FINISHED":
        return { ready: true, state };
      case "ERROR":
        throw new PublishError("permanent", `Threads could not process the video${info.error_message ? `: ${info.error_message}` : ""}.`);
      case "EXPIRED":
        state.containerId = undefined;
        await remember(ctx.postId, state);
        throw new PublishError("transient", "The Threads draft expired. Starting it again.");
      case "PUBLISHED":
        throw new PublishError("permanent", "Threads says this post was already published. Check the account.");
      default:
        return { ready: false, state, retryInMs: 30_000 }; // IN_PROGRESS
    }
  },

  async publish(ctx) {
    const containerId = (ctx.state as ThreadsState).containerId;
    if (!containerId) throw new PublishError("permanent", "There is no Threads post ready to publish.");

    // Plain fetch: if this request is lost on the way we cannot tell whether Threads posted it, and that must not
    // be treated as "nothing was posted".
    const res = await fetch(`${API}/${ctx.accountId}/threads_publish`, {
      ...form(ctx.accessToken, { creation_id: containerId }),
      signal: AbortSignal.timeout(60_000),
      redirect: "manual",
    });
    if (!res.ok) {
      const e = await readError(res);
      if (res.status >= 500 || e.transient) throw new Error(`Threads error while publishing: ${e.message}`);
      throw classify(res, e, "Publishing on Threads");
    }
    const posted = (await res.json()) as { id?: string };
    if (!posted.id) throw new Error("Threads accepted the request but returned no post id.");

    // Already public. A missing link must never turn this into a failure.
    let url: string | undefined;
    try {
      const link = await fetch(`${API}/${posted.id}?${new URLSearchParams({ fields: "permalink", access_token: ctx.accessToken })}`, { signal: AbortSignal.timeout(15_000) });
      if (link.ok) url = ((await link.json()) as { permalink?: string }).permalink;
    } catch {
      /* the link is a convenience */
    }
    return { externalId: posted.id, url };
  },

  /** Posts, views, likes and replies need the threads_manage_insights permission. Without it the numbers stay empty. */
  async stats(accessToken, ids) {
    const out: Record<string, PostStats> = {};
    for (const id of ids) {
      let views: number | null = null;
      let likes: number | null = null;
      let comments: number | null = null;
      try {
        const res = await send(`${API}/${id}/insights?${new URLSearchParams({ metric: "views,likes,replies", access_token: accessToken })}`, {});
        if (res.ok) {
          const data = ((await res.json()) as { data?: { name: string; values?: { value?: number }[] }[] }).data ?? [];
          const get = (name: string) => data.find((d) => d.name === name)?.values?.[0]?.value ?? null;
          views = get("views");
          likes = get("likes");
          comments = get("replies");
        }
      } catch {
        /* the numbers are optional */
      }
      out[id] = { views, likes, comments };
    }
    return out;
  },

  async refresh(token) {
    const res = await send(`${GRAPH}/refresh_access_token?${new URLSearchParams({ grant_type: "th_refresh_token", access_token: token })}`, {});
    if (!res.ok) {
      const e = await readError(res);
      throw classify(res, e, "Renewing the Threads sign-in");
    }
    const fresh = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!fresh.access_token) throw new PublishError("auth", "Threads did not renew the sign-in. Reconnect Threads.");
    return {
      accessToken: fresh.access_token,
      refreshToken: fresh.access_token,
      expiresAt: new Date(Date.now() + (fresh.expires_in ?? 60 * 24 * 3600) * 1000),
    };
  },
};

registerPublisher("threads", threadsPublisher);
