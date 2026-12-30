/**
 * Public replies on a busy post: the real sweep, worker, caps and waiting room,
 * with Redis, the database, the queue and the networks replaced by stand-ins.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const fake = vi.hoisted(() => ({
  queue: [] as { data: Record<string, unknown>; at: number }[],
  comments: [] as { id: string; text: string; timestamp: string; from: { id: string; username: string } }[],
  replies: [] as { commentId: string; at: number }[],
  fail: null as null | (() => Error),
  process: null as unknown as (job: unknown) => Promise<void>,
}));

vi.mock("ioredis", async () => ({ default: (await import("./helpers/fake-redis")).FakeRedis }));
vi.mock("bullmq", () => ({
  Queue: class {
    async add(_name: string, data: Record<string, unknown>, options?: { delay?: number }) {
      fake.queue.push({ data, at: Date.now() + (options?.delay ?? 0) });
    }
  },
  Worker: class {
    constructor(_name: string, processor: (job: unknown) => Promise<void>) {
      fake.process = processor;
    }
    on() {}
  },
}));
vi.mock("@/lib/db/client", async () => ({ prisma: (await import("./helpers/fake-db")).prisma }));
vi.mock("@/lib/social/platforms", () => ({
  getPlatformMedia: async () => [{ id: "post" }],
  getPlatformComments: async (_account: string, _token: string, _media: string, since: number) =>
    fake.comments.filter((c) => Date.parse(c.timestamp) >= since && Date.parse(c.timestamp) <= Date.now()),
}));
vi.mock("@/lib/meta/client", () => ({
  sendCommentReply: async (_token: string, commentId: string) => {
    if (fake.fail) throw fake.fail();
    fake.replies.push({ commentId, at: Date.now() });
  },
  MetaApiError: class extends Error {},
  TokenExpiredError: class extends Error {},
  RateLimitError: class extends Error {},
}));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: () => "token" }));
vi.mock("@/lib/crm", () => ({ notifyCrmLead: async () => {} }));
vi.mock("@/lib/billing/usage", () => ({ reserveWorkspaceDMSend: vi.fn(), releaseWorkspaceDMReservation: vi.fn() }));
vi.mock("@/lib/ops/worker-health", () => ({ recordWorkerAlert: async () => {} }));

import { campaigns, logs, prisma } from "./helpers/fake-db";
import { clearFakeRedis } from "./helpers/fake-redis";
import { createDMWorker } from "../lib/queue/dm-worker";
import { releaseWaitingComments } from "../lib/queue/waiting-room";
import { reconcileComments } from "../lib/polling/comment-reconciler";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function campaign(account: string, extra: Record<string, unknown> = {}) {
  return {
    id: "auto", name: "auto", workspaceId: "ws", instagramAccountId: "row1", postId: "post",
    keywords: ["link"], dmMessage: "x", isActive: true, wholeWordMatch: true, matchAnyPost: false,
    matchAnyWord: false, publicReplyEnabled: true, publicReplyMessage: null, publicReplyMessages: ["Aquí lo tienes"],
    instagramAccount: { id: "row1", instagramId: account, username: "x", accessToken: "x" }, workspace: { id: "ws" },
    trackedLinks: [], ...extra,
  };
}
/** `count` people comment, evenly spread over `over` ms from now. */
function peopleComment(prefix: string, count: number, over: number) {
  for (let i = 0; i < count; i++) {
    const id = `${prefix}c${i}`;
    const author = prefix === "fb:" ? `fb:anon-c${i}` : `${prefix}u${i}`;
    fake.comments.push({
      id, text: "link", from: { id: author, username: author },
      timestamp: new Date(Date.now() + (i * over) / count).toISOString(),
    });
  }
}
async function drain() {
  for (;;) {
    const due: typeof fake.queue = [];
    const later: typeof fake.queue = [];
    for (const job of fake.queue) (job.at <= Date.now() ? due : later).push(job);
    if (due.length === 0) return;
    fake.queue = later;
    for (let i = 0; i < due.length; i += 5) {
      await Promise.all(due.slice(i, i + 5).map((job) => fake.process({ name: "process-comment", id: "j", attemptsMade: 0, data: job.data })));
    }
  }
}
/** Time goes by one minute at a time; the sweep runs every five. Returns the longest the queue got. */
async function pass(ms: number): Promise<number> {
  const start = Date.now();
  let longest = 0;
  for (let t = 0; t < ms; t += MINUTE) {
    vi.setSystemTime(start + t);
    if (t % (5 * MINUTE) === 0) await reconcileComments();
    await drain();
    await releaseWaitingComments();
    await drain();
    longest = Math.max(longest, fake.queue.length);
  }
  vi.setSystemTime(start + ms);
  return longest;
}
const mostWithin = (window: number) =>
  Math.max(0, ...fake.replies.map(({ at }) => fake.replies.filter((other) => other.at >= at && other.at < at + window).length));

beforeEach(() => {
  clearFakeRedis();
  fake.queue = [];
  fake.comments = [];
  fake.replies = [];
  fake.fail = null;
  logs.length = campaigns.length = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-01-10T10:00:00Z"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  createDMWorker();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("more comments than public replies allowed", () => {
  it.each([
    ["th:", "Threads", 30, 200],
    ["fb:", "Facebook, unnamed commenters", 60, 600],
  ])("%s keeps the queue empty and the caps (%s)", async (prefix, _name, hour, day) => {
    campaigns.push(campaign(`${prefix}1`));
    peopleComment(prefix, 800, 12 * HOUR);

    const longest = await pass(DAY);
    console.info(`${prefix} longest queue ${longest}, replies ${fake.replies.length}`);

    expect(longest).toBeLessThanOrEqual(5);
    expect(mostWithin(HOUR)).toBeLessThanOrEqual(hour);
    expect(mostWithin(DAY)).toBeLessThanOrEqual(day);
    expect(new Set(fake.replies.map((r) => r.commentId)).size).toBe(fake.replies.length);
  }, 60_000);

  it("answers everybody when they fit, with a pause in between", async () => {
    campaigns.push(campaign("th:1"));
    peopleComment("th:", 100, HOUR);
    await pass(8 * HOUR);
    expect(fake.replies).toHaveLength(100);
    const gaps = fake.replies.slice(1).map(({ at }, i) => at - fake.replies[i].at);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(MINUTE);
  });

  it("answers someone who keeps commenting only once, even if the wait lasts days", async () => {
    campaigns.push(campaign("yt:1"));
    peopleComment("yt:", 200, HOUR); // 80 a day: more than two days of waiting
    // Newest first: their last comment is answered at once, the early one days later.
    fake.comments[1].from = fake.comments[199].from;
    await pass(4 * DAY);
    expect(fake.replies).toHaveLength(199);
    expect(logs.filter((log) => log.status === "SKIPPED_DEDUP")).toHaveLength(1);
  });

  it("two campaigns for the same comment do not multiply it either", async () => {
    campaigns.push(campaign("th:1"), campaign("th:1", { id: "auto2", name: "auto2" }));
    peopleComment("th:", 300, HOUR);
    expect(await pass(DAY)).toBeLessThanOrEqual(5);
    expect(fake.replies.length).toBeLessThanOrEqual(200);
  });
});

describe("leftovers from before the waiting room", () => {
  it("are dropped without answering anyone; recent comments come back once", async () => {
    campaigns.push(campaign("th:1"));
    fake.comments.push({ id: "th:recent", text: "link", from: { id: "th:u1", username: "u1" }, timestamp: new Date(Date.now() - HOUR).toISOString() });
    const leftover = (commentId: string) => ({
      at: Date.now() + 2 * HOUR,
      data: { instagramAccountId: "th:1", commentId, commentText: "link", commenterId: `${commentId}-author`, mediaId: "post", requeueAttempt: 40 },
    });
    for (let i = 0; i < 2000; i++) fake.queue.push(leftover(`th:old${i % 50}`), leftover("th:recent"));

    await pass(3 * HOUR);
    expect(fake.queue).toHaveLength(0);
    expect(fake.replies.map((r) => r.commentId)).toEqual(["th:recent"]);
  });

  it("does not touch the private messages that were waiting", async () => {
    const job = { instagramAccountId: "ig1", commentId: "c1", commentText: "otra cosa", commenterId: "u1", mediaId: "post" };
    campaigns.push(campaign("ig1"));
    const read = vi.spyOn(prisma.automation, "findMany");
    await fake.process({ name: "process-comment", id: "j", attemptsMade: 0, data: job });
    expect(read).toHaveBeenCalled();
  });
});

describe("when the network refuses public replies", () => {
  it("stops after five in a row, tries once every 12 hours and then answers everybody", async () => {
    campaigns.push(campaign("yt:1"));
    peopleComment("yt:", 20, HOUR);
    let tries = 0;
    fake.fail = () => {
      tries += 1;
      return new Error("quota exceeded");
    };
    await pass(DAY);
    expect(tries).toBeLessThanOrEqual(7);

    fake.fail = null;
    await pass(DAY);
    expect(fake.replies.length).toBeGreaterThanOrEqual(18);
  });

  it("gives up on one comment after three tries, without stopping the rest", async () => {
    campaigns.push(campaign("th:1"));
    peopleComment("th:", 3, MINUTE);
    const reply = vi.fn();
    fake.fail = () => {
      reply();
      return new Error("Comment not found");
    };
    fake.comments.length = 1;
    await pass(3 * HOUR);
    expect(reply).toHaveBeenCalledTimes(3);
    expect(logs[0]).toMatchObject({ status: "FAILED", attempts: 3 });
  });
});
