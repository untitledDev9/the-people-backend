import { PublishError } from "./types.js";

/** Shared by the Meta platforms (Instagram, Threads): they answer with the same error shape. */

interface GraphError {
  error?: { message?: string; type?: string; code?: number; error_subcode?: number; is_transient?: boolean; error_user_msg?: string };
}

export interface ReadError {
  message: string;
  code: number;
  subcode: number;
  transient: boolean;
}

export async function readError(res: Response): Promise<ReadError> {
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

/** Meta's error codes, grouped by what to do about them. `label` is the platform name shown to the admin. */
export function classify(res: Response, e: ReadError, what: string, label: string): PublishError {
  const text = `${what}: ${e.message}${e.code ? ` (code ${e.code}${e.subcode ? `/${e.subcode}` : ""})` : ""}`.slice(0, 400);
  if (e.code === 190 || e.code === 102 || res.status === 401) {
    return new PublishError("auth", `${text}. Reconnect ${label}.`);
  }
  if (e.code === 10 || e.code === 283 || (e.code >= 200 && e.code <= 299)) {
    return new PublishError("auth", `${text}. Reconnect ${label} and allow every permission.`);
  }
  if ([4, 17, 32, 613].includes(e.code) || res.status === 429) return new PublishError("rate_limit", text, 30 * 60_000);
  if (e.code === 9007 || e.transient || e.code === 1 || e.code === 2 || res.status >= 500) return new PublishError("transient", text);
  return new PublishError("permanent", text);
}

/** Network failures and timeouts before a reply are worth retrying (for requests that post nothing). */
export async function send(url: string, init: RequestInit, timeoutMs = 60_000): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
  } catch (err) {
    throw new PublishError("transient", `Could not reach ${new URL(url).hostname}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The video address answers (Cloudinary makes the 9:16 copy on the first request, and says 423 until it is ready). */
export class NotReady extends Error {}

export async function fileIsReady(url: string, reframed: boolean): Promise<void> {
  const res = await send(url, { headers: { Range: "bytes=0-0" } });
  void res.body?.cancel();
  if (res.status === 423) throw new NotReady();
  if (res.status !== 206 && res.status !== 200) {
    if (reframed && res.status < 500) throw new NotReady();
    throw new PublishError(res.status >= 500 ? "transient" : "permanent", `The stored video could not be read (HTTP ${res.status}).`);
  }
}
