/**
 * Rate Limiter
 *
 * Decides when an account may start another private conversation (the private
 * reply to a comment).
 *
 * Meta documents a ceiling of 750 private replies per hour per account, but
 * staying under it does not keep an account safe: Instagram can block messaging
 * on accounts that send far fewer, when a viral "comment X and I'll send it" reel
 * sets off hundreds of near-identical messages. So Instagram gets its own, much
 * lower caps, and the sends are spread out instead of leaving in a burst.
 * https://developers.facebook.com/docs/graph-api/overview/rate-limiting/
 *
 * Meta publishes no "safe" number. 30 an hour and 200 a day are the caps this app
 * already uses on Threads; IG_DM_MAX_PER_HOUR and IG_DM_MAX_PER_DAY change them.
 *
 * Whoever does not get a slot waits (lib/queue/waiting-room.ts), nothing is lost
 * right away. Replies to someone who tapped a button or wrote first do not count.
 */

import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { platformOf } from "@/lib/social/ids";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const META_HOURLY_LIMIT = 750;
/** How long an account stays quiet after Instagram refuses its messages. */
export const DM_PAUSE_MS = 12 * HOUR_MS;
/** This many refusals in a row, with no message delivered in between, is a block. */
export const DM_FAILURES_TO_PAUSE = 5;
const LOCK_MS = 5000;

let redis: Redis | null = null;

function getRedis(): Redis {
  if (!redis) {
    redis = new Redis(process.env.REDIS_URL!, {
      maxRetriesPerRequest: null, // required by BullMQ
    });
  }
  return redis;
}

function capFromEnv(name: string, fallback: number): number {
  const value = Math.floor(Number(process.env[name]));
  return value >= 1 ? value : fallback;
}

/** `spread`: one at a time with a pause in between, instead of all at once. */
export function dmCaps(accountId: string): { hour: number; day: number; spread: boolean } {
  if (platformOf(accountId) !== "INSTAGRAM") {
    return { hour: META_HOURLY_LIMIT, day: META_HOURLY_LIMIT * 24, spread: false };
  }
  return {
    hour: Math.min(META_HOURLY_LIMIT, capFromEnv("IG_DM_MAX_PER_HOUR", 30)),
    day: capFromEnv("IG_DM_MAX_PER_DAY", 200),
    spread: true,
  };
}

const sentKey = (accountId: string) => `dm:sent:${accountId}`; // sorted set: when each one went out
const nextKey = (accountId: string) => `dm:next:${accountId}`; // not before this moment
const pauseKey = (accountId: string) => `dm:pause:${accountId}`;
const failuresKey = (accountId: string) => `dm:failures:${accountId}`;

/** How many private replies could go out right now. Looks, takes nothing. */
export async function freeDMSlots(accountId: string, now = Date.now()): Promise<number> {
  const client = getRedis();
  const caps = dmCaps(accountId);
  await client.zremrangebyscore(sentKey(accountId), "-inf", now - DAY_MS);
  const [paused, next, lastDay, lastHour] = await Promise.all([
    client.get(pauseKey(accountId)),
    client.get(nextKey(accountId)),
    client.zcard(sentKey(accountId)),
    client.zcount(sentKey(accountId), `(${now - HOUR_MS}`, "+inf"),
  ]);
  if (Math.max(Number(paused ?? 0), Number(next ?? 0)) > now) return 0;
  const free = Math.max(0, Math.min(caps.hour - lastHour, caps.day - lastDay));
  return caps.spread ? Math.min(free, 1) : free;
}

/**
 * Take a slot to send one private reply now. The hour and the day are the last
 * 60 minutes and the last 24 hours, not clock hours: there is no moment at which
 * the counter resets and lets two bursts through back to back.
 *
 * The worker handles several comments at once, so reading and taking happen
 * under a lock. If the lock does not come, the answer is no: the comment waits.
 */
export async function reserveDMSlot(accountId: string): Promise<boolean> {
  const client = getRedis();
  const lock = `dm:lock:${accountId}`;
  const mine = randomUUID();
  let locked = false;
  for (let i = 0; i < 40 && !locked; i++) {
    locked = (await client.set(lock, mine, "PX", LOCK_MS, "NX")) === "OK";
    if (!locked) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!locked) return false;

  try {
    const now = Date.now();
    if ((await freeDMSlots(accountId, now)) < 1) return false;
    await client.zadd(sentKey(accountId), now, `${now}:${mine}`);
    await client.pexpire(sentKey(accountId), DAY_MS);
    const { hour, spread } = dmCaps(accountId);
    if (spread) {
      // Between half and all of an even share of the hour, never the same gap.
      const gap = Math.round((HOUR_MS / hour) * (0.5 + Math.random() / 2));
      await client.set(nextKey(accountId), String(now + gap), "PX", gap);
    }
    return true;
  } finally {
    if ((await client.get(lock)) === mine) await client.del(lock);
  }
}

/** Instagram is refusing messages: stop insisting for a while. */
export async function pauseDMs(accountId: string): Promise<void> {
  await getRedis().set(pauseKey(accountId), String(Date.now() + DM_PAUSE_MS), "PX", DM_PAUSE_MS);
}

/**
 * Count a refusal; true when there are enough in a row to call it a block. The
 * count is only cleared by a delivered message, so when the pause ends a single
 * new refusal is enough to pause again.
 */
export async function noteDMFailure(accountId: string): Promise<boolean> {
  return (await getRedis().incr(failuresKey(accountId))) >= DM_FAILURES_TO_PAUSE;
}

export async function clearDMFailures(accountId: string): Promise<void> {
  await getRedis().del(failuresKey(accountId));
}

/** Take one slot of a counter that expires by itself: {taken, count, left}. */
const RESERVE_SLOT_SCRIPT = `
local current = tonumber(redis.call("GET", KEYS[1]) or "0")
local max = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])

if current >= max then
  return {0, current, 0}
end

local next_count = redis.call("INCR", KEYS[1])
if next_count == 1 then
  redis.call("EXPIRE", KEYS[1], ttl)
end

return {1, next_count, max - next_count}
`;

function toScriptNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") return Number.parseInt(value, 10);
  return 0;
}

/* ---------------------------------------------------------------------------
   Public replies on Threads and YouTube.

   These networks have no DMs, so the campaign answers in public — exactly
   what their spam systems watch most. The caps below are deliberately far
   under each platform's real limits (Threads allows ~1,000 replies a day;
   YouTube's default quota is ~200 replies a day) so a busy post never looks
   like a bot. Anything over the cap waits and goes out later, it is not lost.
   --------------------------------------------------------------------------- */
const PUBLIC_REPLY_CAPS: Record<string, { hour: number; day: number }> = {
  THREADS: { hour: 30, day: 200 },
  YOUTUBE: { hour: 12, day: 80 },
  // Only unnamed commenters (public reply, no DM) go through this cap.
  FACEBOOK: { hour: 60, day: 600 },
};

export async function reservePublicReplySlot(
  accountId: string,
  platform: string
): Promise<{ allowed: boolean; retryInMs: number }> {
  const cap = PUBLIC_REPLY_CAPS[platform];
  if (!cap) return { allowed: true, retryInMs: 0 };
  const client = getRedis();
  const hourKey = `rate:pub:h:${accountId}`;
  const dayKey = `rate:pub:d:${accountId}`;
  const day = toScriptNumber(await client.get(dayKey));
  if (day >= cap.day) {
    const ttl = await client.ttl(dayKey);
    return { allowed: false, retryInMs: Math.max(60, ttl) * 1000 };
  }
  const hour = await client.eval(RESERVE_SLOT_SCRIPT, 1, hourKey, cap.hour, 3600);
  if (toScriptNumber(Array.isArray(hour) ? hour[0] : 0) !== 1) {
    const ttl = await client.ttl(hourKey);
    return { allowed: false, retryInMs: Math.max(60, ttl) * 1000 };
  }
  await client.eval(RESERVE_SLOT_SCRIPT, 1, dayKey, cap.day, 86400);
  return { allowed: true, retryInMs: 0 };
}
