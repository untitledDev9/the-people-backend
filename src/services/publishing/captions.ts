import type { Platform } from "../social/types.js";

export interface CaptionVars {
  number: number;
  name: string;
  location?: string;
  event?: string;
}

/** Fills {number} {name} {location} {event}. A line whose placeholder has no value is left out. */
export function renderCaption(template: string, vars: CaptionVars): string {
  const values: Record<string, string> = {
    number: String(vars.number).padStart(4, "0"), // the same four digits the site shows
    name: vars.name,
    location: vars.location ?? "",
    event: vars.event ?? "",
  };
  return template
    .split("\n")
    .filter((line) => ![...line.matchAll(/\{(\w+)\}/g)].some(([, key]) => key! in values && !values[key!]))
    .map((line) => line.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match))
    .join("\n")
    .trim();
}

/** Whether the caption already mentions the person, ignoring capital letters and extra spaces. */
export function includesName(caption: string, name: string): boolean {
  const flat = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  return !name.trim() || flat(caption).includes(flat(name));
}

/**
 * Every post names the person. A caption that already does is left alone; one that does not (for example
 * from a template without {name}) gets "Meet <name>" added, in the title for YouTube.
 */
export function ensureName(platform: Platform, caption: string, name: string): string {
  if (includesName(caption, name)) return caption;
  if (platform === "youtube") {
    const [first = "", ...rest] = caption.split("\n");
    const title = `Meet ${name} | ${first}`.trim();
    // A title has room for 100 characters. If the name makes it too long, the old title moves to the description.
    return title.length <= 100 ? [title, ...rest].join("\n") : [`Meet ${name}`, first, ...rest].join("\n");
  }
  return `Meet ${name}!\n${caption}`;
}

/** A caption made from a template, with the person's name guaranteed. */
export const captionFor = (platform: Platform, template: string, vars: CaptionVars) =>
  ensureName(platform, renderCaption(template, vars), vars.name);

/** X counts most emoji and non-Latin characters as two, and every link as 23. */
export function xLength(text: string): number {
  const withLinks = text.replace(/https?:\/\/\S+/g, "x".repeat(23));
  let length = 0;
  for (const { segment } of new Intl.Segmenter().segment(withLinks)) {
    const code = segment.codePointAt(0)!;
    const light =
      code <= 4351 || (code >= 8192 && code <= 8205) || (code >= 8208 && code <= 8223) || (code >= 8242 && code <= 8247);
    length += light && !/\p{Extended_Pictographic}/u.test(segment) ? 1 : 2;
  }
  return length;
}

/** Why a platform would reject this caption, or null when it is fine. */
export function captionProblem(platform: Platform, caption: string): string | null {
  if (!caption.trim()) return "The caption is empty.";
  if (platform === "x") return xLength(caption) > 280 ? "X captions are limited to 280 characters." : null;
  if (platform === "instagram") {
    if (caption.length > 2200) return "Instagram captions are limited to 2,200 characters.";
    if ((caption.match(/#[\p{L}\p{N}_]+/gu)?.length ?? 0) > 30) return "Instagram allows at most 30 hashtags.";
  }
  if (platform === "youtube") {
    // The first line becomes the title, the whole caption the description.
    if (caption.split("\n")[0]!.length > 100) return "The first line is the YouTube title: keep it within 100 characters.";
    if (/[<>]/.test(caption)) return "YouTube does not allow < or >.";
  }
  return caption.length > 5000 ? "Captions are limited to 5,000 characters." : null;
}
