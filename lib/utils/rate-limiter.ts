/**
 * Rate Limiter
 *
 * Decides when an account may send again. Each account has two lanes that never
 * take each other's turns: its private replies (the account id) and its public
 * ones (publicLane), for whoever cannot be messaged: Threads, YouTube and unnamed
 * Facebook commenters.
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
import { platformOf, type Platform } from "@/lib/social/ids";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const META_HOURLY_LIMIT = 750;
/** How long a lane stays quiet after the network refuses what it sends. */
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

const PUBLIC = "public:";
export const publicLane = (accountId: string) => `${PUBLIC}${accountId}`;
export const accountOf = (lane: string) =>
  lane.startsWith(PUBLIC) ? lane.slice(PUBLIC.length) : lane;

// Far below each network's real limits. Identical public replies in bulk are
// what gets accounts flagged.
const PUBLIC_REPLY_CAPS: Record<Platform, { hour: number; day: number }> = {
  THREADS: { hour: 30, day: 200 },
  YOUTUBE: { hour: 12, day: 80 },
  FACEBOOK: { hour: 60, day: 600 },
  INSTAGRAM: { hour: 30, day: 200 },
};

/** `spread`: one at a time with a pause in between, instead of all at once. */
export function capsFor(lane: string): { hour: number; day: number; spread: boolean } {
  if (lane.startsWith(PUBLIC)) {
    return { ...PUBLIC_REPLY_CAPS[platformOf(accountOf(lane))], spread: true };
  }
  if (platformOf(lane) !== "INSTAGRAM") {
    return { hour: META_HOURLY_LIMIT, day: META_HOURLY_LIMIT * 24, spread: false };
  }
  return {
    hour: Math.min(META_HOURLY_LIMIT, capFromEnv("IG_DM_MAX_PER_HOUR", 30)),
    day: capFromEnv("IG_DM_MAX_PER_DAY", 200),
    spread: true,
  };
}

const sentKey = (lane: string) => `dm:sent:${lane}`; // sorted set: when each one went out
const nextKey = (lane: string) => `dm:next:${lane}`; // not before this moment
const pauseKey = (lane: string) => `dm:pause:${lane}`;
const failuresKey = (lane: string) => `dm:failures:${lane}`;

/** How many could go out right now. Looks, takes nothing. */
export async function freeSlots(lane: string, now = Date.now()): Promise<number> {
  const client = getRedis();
  const caps = capsFor(lane);
  await client.zremrangebyscore(sentKey(lane), "-inf", now - DAY_MS);
  const [paused, next, lastDay, lastHour] = await Promise.all([
    client.get(pauseKey(lane)),
    client.get(nextKey(lane)),
    client.zcard(sentKey(lane)),
    client.zcount(sentKey(lane), `(${now - HOUR_MS}`, "+inf"),
  ]);
  if (Math.max(Number(paused ?? 0), Number(next ?? 0)) > now) return 0;
  const free = Math.max(0, Math.min(caps.hour - lastHour, caps.day - lastDay));
  return caps.spread ? Math.min(free, 1) : free;
}

/**
 * Take a slot to send one now. The hour and the day are the last 60 minutes and
 * the last 24 hours, not clock hours: there is no moment at which the counter
 * resets and lets two bursts through back to back.
 *
 * The worker handles several comments at once, so reading and taking happen
 * under a lock. If the lock does not come, the answer is no: the comment waits.
 */
export async function reserveSlot(lane: string): Promise<boolean> {
  const client = getRedis();
  const lock = `dm:lock:${lane}`;
  const mine = randomUUID();
  let locked = false;
  for (let i = 0; i < 40 && !locked; i++) {
    locked = (await client.set(lock, mine, "PX", LOCK_MS, "NX")) === "OK";
    if (!locked) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!locked) return false;

  try {
    const now = Date.now();
    if ((await freeSlots(lane, now)) < 1) return false;
    await client.zadd(sentKey(lane), now, `${now}:${mine}`);
    await client.pexpire(sentKey(lane), DAY_MS);
    const { hour, spread } = capsFor(lane);
    if (spread) {
      // Between half and all of an even share of the hour, never the same gap.
      const gap = Math.round((HOUR_MS / hour) * (0.5 + Math.random() / 2));
      await client.set(nextKey(lane), String(now + gap), "PX", gap);
    }
    return true;
  } finally {
    if ((await client.get(lock)) === mine) await client.del(lock);
  }
}

/** The network is refusing what we send: stop insisting for a while. */
export async function pauseSends(lane: string): Promise<void> {
  await getRedis().set(pauseKey(lane), String(Date.now() + DM_PAUSE_MS), "PX", DM_PAUSE_MS);
}

/**
 * Count a refusal; true when there are enough in a row to call it a block. The
 * count is only cleared by a delivered message, so when the pause ends a single
 * new refusal is enough to pause again.
 */
export async function noteFailure(lane: string): Promise<boolean> {
  return (await getRedis().incr(failuresKey(lane))) >= DM_FAILURES_TO_PAUSE;
}

export async function clearFailures(lane: string): Promise<void> {
  await getRedis().del(failuresKey(lane));
}
