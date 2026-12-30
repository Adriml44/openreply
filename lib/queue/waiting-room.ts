/**
 * Waiting room: comments whose reply, private or public, has no slot yet.
 *
 * They are kept here, not as delayed jobs, for two reasons. Nobody knows in
 * advance when their turn comes: it depends on what else goes out, on pauses and
 * on which campaigns are still on. And here each comment can only be once, while
 * a delayed job is invisible to the sweep, which would add another every time.
 *
 * Newest first. After a viral reel there are more people than slots; whoever has
 * just commented still remembers it, and a new reel is not stuck for days behind
 * an old one. Comments of a paused campaign stay put without taking anyone's turn.
 */

import { prisma } from "@/lib/db/client";
import { getDMQueue, getRedisConnection, type ProcessCommentJob } from "./client";
import { accountOf, freeSlots, publicLane } from "@/lib/utils/rate-limiter";
import { isPublicOnly } from "@/lib/social/ids";

// Meta accepts a private reply up to 7 days after the comment. One day of margin.
// A public reply has no deadline, but a week later nobody expects it either.
export const MAX_WAIT_MS = 6 * 24 * 60 * 60 * 1000;
// Sends tried per comment before giving up on it for good.
export const MAX_DM_ATTEMPTS = 3;

const LANES_KEY = "dm:waiting:accounts";
const waitingKey = (lane: string) => `dm:waiting:${lane}`; // sorted set by comment date
const jobsKey = (lane: string) => `dm:waiting:jobs:${lane}`;
const memberOf = (mediaId: string, commentId: string) => `${mediaId}|${commentId}`;

export async function parkComment(job: ProcessCommentJob): Promise<void> {
  const redis = getRedisConnection();
  const lane = isPublicOnly(job.instagramAccountId, job.commenterId)
    ? publicLane(job.instagramAccountId)
    : job.instagramAccountId;
  const member = memberOf(job.mediaId, job.commentId);
  const commentedAt = job.commentedAt ?? Date.now();
  await redis
    .multi()
    .hset(jobsKey(lane), member, JSON.stringify({ ...job, commentedAt }))
    .zadd(waitingKey(lane), commentedAt, member)
    .sadd(LANES_KEY, lane)
    .exec();
}

/** Which of these comments are already waiting. */
export async function waitingAmong(
  accountId: string,
  mediaId: string,
  commentIds: string[]
): Promise<Set<string>> {
  if (commentIds.length === 0) return new Set();
  const members = commentIds.map((id) => memberOf(mediaId, id));
  const redis = getRedisConnection();
  const [privates, publics] = await Promise.all([
    redis.hmget(jobsKey(accountId), ...members),
    redis.hmget(jobsKey(publicLane(accountId)), ...members),
  ]);
  return new Set(commentIds.filter((_, i) => privates[i] !== null || publics[i] !== null));
}

/** True for whoever takes it out: two workers never get the same comment. */
async function takeOut(lane: string, member: string): Promise<boolean> {
  const redis = getRedisConnection();
  const taken = (await redis.zrem(waitingKey(lane), member)) === 1;
  if (taken) await redis.hdel(jobsKey(lane), member);
  return taken;
}

async function dropExpired(lane: string): Promise<void> {
  const expired = await getRedisConnection().zrangebyscore(
    waitingKey(lane),
    "-inf",
    Date.now() - MAX_WAIT_MS
  );
  if (expired.length === 0) return;
  for (const member of expired) await takeOut(lane, member);
  await prisma.dmLog.updateMany({
    where: {
      commentId: { in: expired.map((member) => member.slice(member.indexOf("|") + 1)) },
      status: "PENDING",
      instagramAccount: { instagramId: accountOf(lane) },
    },
    data: {
      status: "SKIPPED_RATE_LIMIT",
      errorMessage: "Its turn never came: too many comments for the caps, and after 6 days it is too late",
    },
  });
}

async function releaseFor(lane: string): Promise<void> {
  await dropExpired(lane);
  let free = await freeSlots(lane);
  if (free === 0) return;

  const active = await prisma.automation.findMany({
    where: { isActive: true, instagramAccount: { instagramId: accountOf(lane) } },
    select: { postId: true, matchAnyPost: true },
  });
  const anyPost = active.some((campaign) => campaign.matchAnyPost);
  const posts = new Set(active.map((campaign) => campaign.postId));

  const redis = getRedisConnection();
  for (const member of await redis.zrevrange(waitingKey(lane), 0, -1)) {
    if (free === 0) break;
    if (!anyPost && !posts.has(member.slice(0, member.indexOf("|")))) continue;
    const job = await redis.hget(jobsKey(lane), member);
    if (!(await takeOut(lane, member)) || !job) continue;
    // The worker takes the slot itself; if someone got there first, it comes back here.
    await getDMQueue().add("process-comment", JSON.parse(job) as ProcessCommentJob);
    free -= 1;
  }
}

/** Runs every few seconds in the worker: whoever has a turn now goes back to the queue. */
export async function releaseWaitingComments(): Promise<void> {
  for (const lane of await getRedisConnection().smembers(LANES_KEY)) {
    try {
      await releaseFor(lane);
    } catch (error) {
      console.error(
        "[DM Worker] Waiting room failed:",
        error instanceof Error ? error.message : "Unknown error"
      );
    }
  }
}
