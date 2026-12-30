/**
 * Private-message caps: how many can go out, how far apart, and when to stop.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("ioredis", async () => ({ default: (await import("./helpers/fake-redis")).FakeRedis }));

import { clearFakeRedis } from "./helpers/fake-redis";
import {
  clearFailures,
  capsFor,
  DM_PAUSE_MS,
  freeSlots,
  noteFailure,
  pauseSends,
  reserveSlot,
  publicLane,
} from "../lib/utils/rate-limiter";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

beforeEach(() => {
  clearFakeRedis();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-01-10T10:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** Ask every 20 seconds, like the worker, and note when each message went out. */
async function insist(account: string, forMs: number): Promise<number[]> {
  const sent: number[] = [];
  const end = Date.now() + forMs;
  while (Date.now() < end) {
    if (await reserveSlot(account)) sent.push(Date.now());
    vi.setSystemTime(Date.now() + 20_000);
  }
  return sent;
}
const mostWithin = (sent: number[], window: number) =>
  Math.max(...sent.map((start) => sent.filter((at) => at >= start && at < start + window).length));

describe("capsFor", () => {
  it("is 30 an hour and 200 a day on Instagram unless the environment says otherwise", () => {
    expect(capsFor("ig1")).toEqual({ hour: 30, day: 200, spread: true });
    vi.stubEnv("IG_DM_MAX_PER_HOUR", "10");
    vi.stubEnv("IG_DM_MAX_PER_DAY", "50");
    expect(capsFor("ig1")).toEqual({ hour: 10, day: 50, spread: true });
  });

  it("never goes over Meta's ceiling and ignores values that make no sense", () => {
    vi.stubEnv("IG_DM_MAX_PER_HOUR", "5000");
    expect(capsFor("ig1").hour).toBe(750);
    for (const wrong of ["", "0", "-3", "muchos"]) {
      vi.stubEnv("IG_DM_MAX_PER_HOUR", wrong);
      expect(capsFor("ig1").hour).toBe(30);
    }
  });

  it("leaves Facebook with Meta's own ceiling", () => {
    expect(capsFor("fb:1")).toMatchObject({ hour: 750, spread: false });
  });
});

describe("public replies", () => {
  it("have their own caps, spread out, on every network", () => {
    expect(capsFor(publicLane("th:1"))).toEqual({ hour: 30, day: 200, spread: true });
    expect(capsFor(publicLane("yt:1"))).toEqual({ hour: 12, day: 80, spread: true });
    expect(capsFor(publicLane("fb:1"))).toEqual({ hour: 60, day: 600, spread: true });
  });

  it("do not use up the private ones of the same account", async () => {
    expect(await reserveSlot(publicLane("fb:1"))).toBe(true);
    expect(await reserveSlot(publicLane("fb:1"))).toBe(false);
    expect(await freeSlots("fb:1")).toBe(750);
  });
});

describe("reserveSlot", () => {
  it("never passes 30 in any hour nor 200 in any 24 hours", async () => {
    const sent = await insist("ig1", 48 * HOUR);
    expect(mostWithin(sent, HOUR)).toBe(30);
    expect(mostWithin(sent, 24 * HOUR)).toBe(200);
    expect(sent.length).toBeGreaterThanOrEqual(390);
  });

  it("leaves at least a minute between two messages", async () => {
    const sent = await insist("ig1", 3 * HOUR);
    const gaps = sent.slice(1).map((at, i) => at - sent[i]);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(MINUTE);
    expect(new Set(gaps).size).toBeGreaterThan(1);
  });

  it("gives one slot when several comments ask at the same time", async () => {
    const answers = await Promise.all(Array.from({ length: 5 }, () => reserveSlot("ig1")));
    expect(answers.filter(Boolean)).toHaveLength(1);
  });

  it("counts each account on its own", async () => {
    expect(await reserveSlot("ig1")).toBe(true);
    expect(await reserveSlot("ig2")).toBe(true);
  });

  it("does not space out Facebook", async () => {
    expect(await reserveSlot("fb:1")).toBe(true);
    expect(await reserveSlot("fb:1")).toBe(true);
    expect(await freeSlots("fb:1")).toBe(748);
  });
});

describe("when Instagram refuses messages", () => {
  it("stays quiet for 12 hours and then allows one", async () => {
    await pauseSends("ig1");
    vi.setSystemTime(Date.now() + DM_PAUSE_MS - 1000);
    expect(await reserveSlot("ig1")).toBe(false);
    vi.setSystemTime(Date.now() + 2000);
    expect(await freeSlots("ig1")).toBe(1);
    expect(await reserveSlot("ig1")).toBe(true);
  });

  it("calls it a block at the fifth refusal in a row, and starts over after a delivery", async () => {
    for (let i = 0; i < 4; i++) expect(await noteFailure("ig1")).toBe(false);
    expect(await noteFailure("ig1")).toBe(true);
    expect(await noteFailure("ig1")).toBe(true);
    await clearFailures("ig1");
    expect(await noteFailure("ig1")).toBe(false);
  });
});
