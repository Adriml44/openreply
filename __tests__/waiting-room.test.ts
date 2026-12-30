/**
 * A viral reel from end to end: the real worker, caps and waiting room, with
 * Redis, the database, the queue and Instagram replaced by in-memory stand-ins.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

type Row = Record<string, unknown>;
type Job = { name: string; data: Record<string, unknown>; id: string; attemptsMade: number };

const fake = vi.hoisted(() => ({
  logs: [] as Record<string, unknown>[],
  campaigns: [] as Record<string, unknown>[],
  queue: [] as { name: string; data: Record<string, unknown>; id: string; attemptsMade: number }[],
  privates: [] as { commentId: string; at: number }[],
  publics: [] as { commentId: string; at: number }[],
  refuse: null as null | (() => Error),
  process: null as unknown as (job: unknown) => Promise<void>,
}));

vi.mock("ioredis", async () => ({ default: (await import("./helpers/fake-redis")).FakeRedis }));

vi.mock("bullmq", () => ({
  Queue: class {
    async add(name: string, data: Record<string, unknown>) {
      fake.queue.push({ name, data, id: `job_${fake.queue.length}`, attemptsMade: 0 });
    }
  },
  Worker: class {
    constructor(_name: string, processor: (job: unknown) => Promise<void>) {
      fake.process = processor;
    }
    on() {}
  },
}));

vi.mock("@/lib/db/client", () => {
  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, wanted]) => {
      if (key === "OR") return (wanted as Row[]).some((option) => matches(row, option));
      if (key === "automationId_commentId") return matches(row, wanted as Row);
      if (key === "instagramAccount") return true; // a single account in these tests
      const value = row[key] ?? null;
      if (wanted === null || typeof wanted !== "object") return value === wanted;
      return Object.entries(wanted as Row).every(([op, x]) => {
        if (op === "not") return value !== x;
        if (op === "in") return (x as unknown[]).includes(value);
        if (op === "gte") return (value as Date) >= (x as Date);
        throw new Error(`Filter not supported by the stand-in: ${op}`);
      });
    });
  const find = async ({ where }: { where: Row }) => fake.logs.find((row) => matches(row, where)) ?? null;
  const change = (row: Row, data: Row) => {
    for (const [key, value] of Object.entries(data)) {
      const by = (value as { increment?: number } | null)?.increment;
      row[key] = by ? Number(row[key]) + by : value;
    }
  };
  return {
    prisma: {
      automation: { findMany: async () => fake.campaigns.filter((campaign) => campaign.isActive) },
      dmLog: {
        findUnique: find,
        findFirst: find,
        create: async ({ data }: { data: Row }) =>
          void fake.logs.push({ attempts: 0, publicReplySentAt: null, createdAt: new Date(), ...data }),
        update: async ({ where, data }: { where: Row; data: Row }) => change((await find({ where }))!, data),
        updateMany: async ({ where, data }: { where: Row; data: Row }) =>
          fake.logs.filter((row) => matches(row, where)).forEach((row) => change(row, data)),
      },
      instagramAccount: { findUnique: async () => ({ workspaceId: "ws" }) },
      operationalEvent: { create: async () => ({}) },
    },
  };
});

vi.mock("@/lib/meta/client", () => ({
  sendPrivateReply: async (_token: string, _account: string, commentId: string) => {
    if (fake.refuse) throw fake.refuse();
    fake.privates.push({ commentId, at: Date.now() });
  },
  sendCommentReply: async (_token: string, commentId: string) => {
    fake.publics.push({ commentId, at: Date.now() });
  },
  MetaApiError: class extends Error {},
  TokenExpiredError: class extends Error {},
  RateLimitError: class extends Error {},
}));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: () => "token" }));
vi.mock("@/lib/crm", () => ({ notifyCrmLead: async () => {} }));
vi.mock("@/lib/billing/usage", () => ({
  reserveWorkspaceDMSend: async () => ({ allowed: true, reserved: true, periodStart: new Date() }),
  releaseWorkspaceDMReservation: async () => ({}),
}));
vi.mock("@/lib/ops/worker-health", () => ({ recordWorkerAlert: async () => {} }));

import { clearFakeRedis } from "./helpers/fake-redis";
import { RateLimitError } from "../lib/meta/client";
import { createDMWorker } from "../lib/queue/dm-worker";
import { MAX_WAIT_MS, parkComment, releaseWaitingComments, waitingAmong } from "../lib/queue/waiting-room";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function campaign(postId: string, extra: Row = {}): Row {
  return {
    id: `auto_${postId}`, name: postId, workspaceId: "ws", instagramAccountId: "row1", postId,
    keywords: ["LINK"], dmMessage: "Aquí tienes: https://example.com", isActive: true,
    wholeWordMatch: true, matchAnyPost: false, matchAnyWord: false, openingDmEnabled: false,
    publicReplyEnabled: true, publicReplyMessage: null, publicReplyMessages: ["Te lo he mandado"],
    instagramAccount: { id: "row1", instagramId: "ig1", accessToken: "x" }, workspace: { id: "ws" },
    trackedLinks: [], ...extra,
  };
}
const comment = (n: number, mediaId = "reel") => ({
  instagramAccountId: "ig1", commentId: `c${n}`, commentText: "link", commenterId: `u${n}`,
  commenterName: `user${n}`, mediaId, commentedAt: Date.now(),
});
async function drain() {
  while (fake.queue.length > 0) {
    const batch = fake.queue.splice(0, 5) as Job[]; // five at a time, like the worker
    await Promise.all(batch.map((job) => fake.process(job)));
  }
}
/** Let time pass in the worker's 20-second steps; `arrive` says who comments at each one. */
async function pass(ms: number, arrive: (since: number) => number[] = () => []) {
  const start = Date.now();
  for (let t = 0; t < ms; t += 20_000) {
    vi.setSystemTime(start + t);
    for (const n of arrive(t)) fake.queue.push({ name: "process-comment", data: comment(n), id: `w${n}`, attemptsMade: 0 });
    await drain();
    await releaseWaitingComments();
    await drain();
  }
  vi.setSystemTime(start + ms);
}
const mostWithin = (sent: { at: number }[], window: number) =>
  Math.max(...sent.map(({ at }) => sent.filter((other) => other.at >= at && other.at < at + window).length));

beforeEach(() => {
  clearFakeRedis();
  fake.logs.length = fake.campaigns.length = fake.queue.length = fake.privates.length = fake.publics.length = 0;
  fake.refuse = null;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-01-10T10:00:00Z"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  createDMWorker();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a viral reel", () => {
  it("2,434 comments in a day: caps kept, nobody twice, no broken promises, the rest closed after 6 days", async () => {
    fake.campaigns.push(campaign("reel"));
    const total = 2434;
    const every = DAY / total;
    let next = 0;
    await pass(8 * DAY, (since) => {
      const now: number[] = [];
      while (next < total && next * every <= since) now.push(next++);
      return now;
    });

    expect(mostWithin(fake.privates, HOUR)).toBeLessThanOrEqual(30);
    expect(mostWithin(fake.privates, DAY)).toBeLessThanOrEqual(200);
    expect(fake.privates.length).toBeGreaterThan(1200);
    expect(new Set(fake.privates.map((dm) => dm.commentId)).size).toBe(fake.privates.length);

    // The public reply goes to exactly the people who got the message.
    expect(fake.publics.map((reply) => reply.commentId)).toEqual(fake.privates.map((dm) => dm.commentId));

    // Everybody ends up either answered or closed with a reason.
    const count = (status: string) => fake.logs.filter((log) => log.status === status).length;
    expect(count("SENT")).toBe(fake.privates.length);
    expect(count("SENT") + count("SKIPPED_RATE_LIMIT")).toBe(total);
    console.info(`Answered ${count("SENT")} of ${total}; most in an hour ${mostWithin(fake.privates, HOUR)}, in a day ${mostWithin(fake.privates, DAY)}`);
  }, 60_000);
});

describe("the waiting room", () => {
  it("sends to the newest comment first", async () => {
    fake.campaigns.push(campaign("reel"));
    for (const n of [1, 2, 3]) {
      await parkComment(comment(n));
      vi.setSystemTime(Date.now() + MINUTE);
    }
    await pass(10 * MINUTE);
    expect(fake.privates.map((dm) => dm.commentId)).toEqual(["c3", "c2", "c1"]);
  });

  it("holds a paused campaign without blocking the others, and resumes it later", async () => {
    const paused = campaign("old", { isActive: false });
    fake.campaigns.push(paused, campaign("reel"));
    await parkComment(comment(1, "reel"));
    vi.setSystemTime(Date.now() + MINUTE);
    await parkComment(comment(2, "old"));

    await pass(10 * MINUTE);
    expect(fake.privates.map((dm) => dm.commentId)).toEqual(["c1"]);
    expect(await waitingAmong("ig1", "old", ["c2", "c9"])).toEqual(new Set(["c2"]));

    paused.isActive = true;
    await pass(10 * MINUTE);
    expect(fake.privates.map((dm) => dm.commentId)).toEqual(["c1", "c2"]);
  });

  it("during a block tries once every 12 hours, says nothing in public, and picks up afterwards", async () => {
    fake.campaigns.push(campaign("reel"));
    let tries = 0;
    fake.refuse = () => {
      tries += 1;
      return new (RateLimitError as unknown as new (m: string) => Error)("blocked");
    };
    await pass(DAY, (since) => (since < 10 * 20_000 ? [since / 20_000] : []));
    expect(tries).toBeLessThanOrEqual(3);
    expect(fake.publics).toHaveLength(0);
    expect(fake.logs.every((log) => log.status === "PENDING")).toBe(true);

    fake.refuse = null;
    await pass(13 * HOUR);
    expect(fake.privates).toHaveLength(10);
    expect(fake.publics).toHaveLength(10);
  });

  it("answers someone who comments twice only once, even if the first is still waiting", async () => {
    fake.campaigns.push(campaign("reel"));
    fake.queue.push({ name: "process-comment", data: comment(0), id: "a", attemptsMade: 0 });
    await drain(); // takes the slot
    for (const n of [1, 2]) {
      fake.queue.push({ name: "process-comment", data: { ...comment(n), commenterId: "same" }, id: `b${n}`, attemptsMade: 0 });
      await drain();
    }
    await pass(10 * MINUTE);
    expect(fake.privates.map((dm) => dm.commentId)).toEqual(["c0", "c1"]);
  });

  it("closes what never got its turn", async () => {
    fake.campaigns.push(campaign("reel", { isActive: false }));
    fake.logs.push({ automationId: "auto_reel", commentId: "c1", status: "PENDING" });
    await parkComment(comment(1));
    vi.setSystemTime(Date.now() + MAX_WAIT_MS + 1000);
    await releaseWaitingComments();
    expect(fake.logs[0].status).toBe("SKIPPED_RATE_LIMIT");
    expect(await waitingAmong("ig1", "reel", ["c1"])).toEqual(new Set());
  });
});
