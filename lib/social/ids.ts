/**
 * Multi-network ids.
 *
 * Instagram ids are stored as-is. Facebook, Threads and YouTube ids are stored
 * with a short prefix ("fb:", "th:", "yt:") everywhere they live — account ids,
 * post ids, comment ids, user ids. That keeps the whole pipeline (webhooks,
 * queue, DmLog, rate limits, dedup) unchanged, and lets the API clients route
 * each call to the right network just by looking at the id.
 */
export type Platform = "INSTAGRAM" | "FACEBOOK" | "THREADS" | "YOUTUBE";

const PREFIX: Record<Exclude<Platform, "INSTAGRAM">, string> = {
  FACEBOOK: "fb:",
  THREADS: "th:",
  YOUTUBE: "yt:",
};

export function platformOf(id: string | null | undefined): Platform {
  if (!id) return "INSTAGRAM";
  if (id.startsWith("fb:")) return "FACEBOOK";
  if (id.startsWith("th:")) return "THREADS";
  if (id.startsWith("yt:")) return "YOUTUBE";
  return "INSTAGRAM";
}

/** The id the network itself understands (prefix removed). */
export function rawId(id: string): string {
  return platformOf(id) === "INSTAGRAM" ? id : id.slice(3);
}

export function withPrefix(platform: Platform, id: string): string {
  if (platform === "INSTAGRAM") return id;
  const p = PREFIX[platform];
  return id.startsWith(p) ? id : p + id;
}

/** Threads and YouTube have no DMs in their APIs: campaigns there only reply in public. */
export function supportsDm(platform: Platform): boolean {
  return platform === "INSTAGRAM" || platform === "FACEBOOK";
}

/**
 * Facebook hides who wrote a comment (no `from`) unless the commenter is a Page
 * or the app has advanced access to user content. Such comments still deserve a
 * reply: they get a per-comment stand-in id, are answered in public only (there
 * is nobody to DM) and are never sent to the CRM.
 */
export function anonymousCommenterId(commentId: string): string {
  return `fb:anon-${rawId(commentId)}`;
}

export function isAnonymousCommenter(id: string | null | undefined): boolean {
  return Boolean(id?.startsWith("fb:anon-"));
}

/** Nobody to message: the public reply is the whole answer. */
export function isPublicOnly(accountId: string, commenterId: string): boolean {
  return !supportsDm(platformOf(accountId)) || isAnonymousCommenter(commenterId);
}

/** Only Instagram tells us whether someone follows the account. */
export function canVerifyFollow(platform: Platform): boolean {
  return platform === "INSTAGRAM";
}

export const PLATFORM_LABEL: Record<Platform, string> = {
  INSTAGRAM: "Instagram",
  FACEBOOK: "Facebook",
  THREADS: "Threads",
  YOUTUBE: "YouTube",
};
