import { cloudinary } from "../../config/cloudinary.js";
import { env } from "../../config/env.js";
import { PublishError } from "./types.js";

/**
 * Shorts, Reels and similar formats only accept vertical (or square) video. A landscape clip is not
 * cropped, because that could cut a person out of the frame. Instead Cloudinary makes a separate 9:16
 * copy with the whole picture in the middle and a blurred version of it behind. The stored original is
 * never touched.
 */
const WIDTH = 1080;
const HEIGHT = 1920;

export interface VideoInfo {
  width: number;
  height: number;
  /** Seconds, when Cloudinary knows it. */
  duration: number | null;
}

export async function videoInfo(publicId: string): Promise<VideoInfo> {
  const auth = Buffer.from(`${env.CLOUDINARY_API_KEY}:${env.CLOUDINARY_API_SECRET}`).toString("base64");
  const url = `https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/resources/video/upload/${publicId}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    throw new PublishError("transient", `Could not reach Cloudinary: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (res.status === 404) throw new PublishError("permanent", "The video is no longer in Cloudinary.");
  if (res.status === 420 || res.status === 429) throw new PublishError("rate_limit", "Cloudinary is busy. Trying again later.", 10 * 60_000);
  if (!res.ok) throw new PublishError(res.status >= 500 ? "transient" : "permanent", `Cloudinary could not describe the video (HTTP ${res.status}).`);

  const body = (await res.json()) as { width?: number; height?: number; duration?: number; rotation?: number };
  let { width = 0, height = 0 } = body;
  // A phone video stored sideways with a rotation flag plays the other way round.
  if (Math.abs(body.rotation ?? 0) % 180 === 90) [width, height] = [height, width];
  return { width, height, duration: typeof body.duration === "number" && body.duration > 0 ? body.duration : null };
}

export const isVertical = (info: VideoInfo) => info.height >= info.width;

/** The address of the 9:16 copy. Cloudinary makes it the first time it is asked for. */
export function verticalUrl(publicId: string): string {
  return cloudinary.url(publicId, {
    resource_type: "video",
    type: "upload",
    secure: true,
    format: "mp4",
    transformation: [
      { width: WIDTH, height: HEIGHT, crop: "pad", background: "blurred:400:15" },
      { fetch_format: "mp4", video_codec: "h264", quality: "auto" },
    ],
  });
}

export interface ShortSource {
  url: string;
  /** True when a vertical copy is used because the original is landscape. */
  reframed: boolean;
  duration: number | null;
}

/** Which file to send to a vertical-video platform: the stored video when it already fits, else the 9:16 copy. */
export async function sourceForVerticalVideo(videoUrl: string, publicId: string): Promise<ShortSource> {
  if (!env.cloudinaryConfigured) return { url: videoUrl, reframed: false, duration: null };
  const info = await videoInfo(publicId);
  return isVertical(info)
    ? { url: videoUrl, reframed: false, duration: info.duration }
    : { url: verticalUrl(publicId), reframed: true, duration: info.duration };
}
