/**
 * Waiting room: comments whose private reply has no slot yet.
 *
 * They are kept here, not as delayed jobs, because nobody knows in advance when
 * their turn comes: it depends on what else goes out, on pauses and on which
 * campaigns are still on.
 *
 * Newest first. After a viral reel there are more people than slots; whoever has
 * just commented still remembers it, and a new reel is not stuck for days behind
 * an old one. Comments of a paused campaign stay put without taking anyone's turn.
 */

import { prisma } from "@/lib/db/client";
import { getDMQueue, getRedisConnection, type ProcessCommentJob } from "./client";
import { freeDMSlots } from "@/lib/utils/rate-limiter";

// Meta accepts a private reply up to 7 days after the comment. One day of margin.
export const MAX_WAIT_MS = 6 * 24 * 60 * 60 * 1000;
// Sends tried per comment before giving up on it for good.
export const MAX_DM_ATTEMPTS = 3;

const ACCOUNTS_KEY = "dm:waiting:accounts";
const waitingKey = (accountId: string) => `dm:waiting:${accountId}`; // sorted set by comment date
const jobsKey = (accountId: string) => `dm:waiting:jobs:${accountId}`;
const memberOf = (mediaId: string, commentId: string) => `${mediaId}|${commentId}`;

export async function parkComment(job: ProcessCommentJob): Promise<void> {
  const redis = getRedisConnection();
  const account = job.instagramAccountId;
  const member = memberOf(job.mediaId, job.commentId);
  const commentedAt = job.commentedAt ?? Date.now();
  await redis
    .multi()
    .hset(jobsKey(account), member, JSON.stringify({ ...job, commentedAt }))
    .zadd(waitingKey(account), commentedAt, member)
    .sadd(ACCOUNTS_KEY, account)
    .exec();
}

/** Which of these comments are already waiting. */
export async function waitingAmong(
  accountId: string,
  mediaId: string,
  commentIds: string[]
): Promise<Set<string>> {
  if (commentIds.length === 0) return new Set();
  const jobs = await getRedisConnection().hmget(
    jobsKey(accountId),
    ...commentIds.map((id) => memberOf(mediaId, id))
  );
  return new Set(commentIds.filter((_, i) => jobs[i] !== null));
}

/** True for whoever takes it out: two workers never get the same comment. */
async function takeOut(accountId: string, member: string): Promise<boolean> {
  const redis = getRedisConnection();
  const taken = (await redis.zrem(waitingKey(accountId), member)) === 1;
  if (taken) await redis.hdel(jobsKey(accountId), member);
  return taken;
}

async function dropExpired(accountId: string): Promise<void> {
  const expired = await getRedisConnection().zrangebyscore(
    waitingKey(accountId),
    "-inf",
    Date.now() - MAX_WAIT_MS
  );
  if (expired.length === 0) return;
  for (const member of expired) await takeOut(accountId, member);
  await prisma.dmLog.updateMany({
    where: {
      commentId: { in: expired.map((member) => member.slice(member.indexOf("|") + 1)) },
      status: "PENDING",
      instagramAccount: { instagramId: accountId },
    },
    data: {
      status: "SKIPPED_RATE_LIMIT",
      errorMessage: "Its turn never came: Meta only allows a private reply for 7 days after the comment",
    },
  });
}

async function releaseFor(accountId: string): Promise<void> {
  await dropExpired(accountId);
  let free = await freeDMSlots(accountId);
  if (free === 0) return;

  const active = await prisma.automation.findMany({
    where: { isActive: true, instagramAccount: { instagramId: accountId } },
    select: { postId: true, matchAnyPost: true },
  });
  const anyPost = active.some((campaign) => campaign.matchAnyPost);
  const posts = new Set(active.map((campaign) => campaign.postId));

  const redis = getRedisConnection();
  for (const member of await redis.zrevrange(waitingKey(accountId), 0, -1)) {
    if (free === 0) break;
    if (!anyPost && !posts.has(member.slice(0, member.indexOf("|")))) continue;
    const job = await redis.hget(jobsKey(accountId), member);
    if (!(await takeOut(accountId, member)) || !job) continue;
    // The worker takes the slot itself; if someone got there first, it comes back here.
    await getDMQueue().add("process-comment", JSON.parse(job) as ProcessCommentJob);
    free -= 1;
  }
}

/** Runs every few seconds in the worker: whoever has a turn now goes back to the queue. */
export async function releaseWaitingComments(): Promise<void> {
  for (const accountId of await getRedisConnection().smembers(ACCOUNTS_KEY)) {
    try {
      await releaseFor(accountId);
    } catch (error) {
      console.error(
        "[DM Worker] Waiting room failed:",
        error instanceof Error ? error.message : "Unknown error"
      );
    }
  }
}
